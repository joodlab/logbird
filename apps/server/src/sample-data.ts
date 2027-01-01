import { randomUUID } from 'node:crypto';
import {
  ASYNC_INSERT_FLUSH_BOUND_MS,
  deleteAndVerify,
  INGEST_CLAIM_LEASE_MS,
  normalizeEvent,
  projectMaintenance,
  rawEventIdentities,
  read,
  repairEventIndex,
} from '@logbird/clickhouse';
import { SAMPLE_DATA_EVENTS, SAMPLE_DATA_SOURCE, SAMPLE_DATA_SOURCES } from '@logbird/contracts';
import { assertDeletionAllowed, cancelStagedRetention, confirmIngestReceipts, prisma } from '@logbird/database';
import { rebuildProjectReadModel } from '@logbird/worker/project-repair';
import { maintenanceClickhouse } from './clickhouse';
import { beginDestructiveMaintenance, reconcileDestructiveMaintenance } from './destructive-maintenance';
import { ApiError } from './errors';
import { insertImmutableEvents } from './immutable-ingest';
import { requireEventRoom } from './usage-metering';

/** Caller holds the same cross-process project lock as ingestion and retention. */
export async function removeSampleData(projectId: string) {
  // Any integration may send the sample source, so this can delete events that are not samples.
  await assertDeletionAllowed(projectId);
  // Tagged: project deletion stops these statements if a failed call left them running in ClickHouse.
  const clickhouse = projectMaintenance(maintenanceClickhouse, projectId);
  const expired = new Date(Date.now() - INGEST_CLAIM_LEASE_MS - ASYNC_INSERT_FLUSH_BOUND_MS);
  if (await prisma.ingestReceipt.findFirst({ where: { projectId, confirmedAt: null, claimedAt: { gte: expired } } }))
    throw new ApiError(503, 'ingest_pending', 'An event write must settle before replacing sample data. Retry shortly.');
  // A staged retention run counted these rows: it must not publish after they are gone, even if this fails partway.
  await cancelStagedRetention(projectId, prisma, 'Sample data was removed during the run; the next run retries.');
  await beginDestructiveMaintenance(projectId);
  await clickhouse.command({ query: 'SYSTEM FLUSH ASYNC INSERT QUEUE', clickhouse_settings: { max_execution_time: 30 } });
  const removed = await read<{ event_id: string }>(
    clickhouse,
    'SELECT DISTINCT event_id FROM events WHERE project_id={p:String} AND source IN {source:Array(String)}',
    { p: projectId, source: SAMPLE_DATA_SOURCES },
  );
  // If this fails closed after deleting some parts' rows, a retry recomputes `removed` from the rows still visible, so
  // the already-deleted ids keep their pointers and receipts. That is harmless: sample ids are random and never resent,
  // and a dangling pointer falls back to the raw rows.
  await deleteAndVerify(clickhouse, projectId, 'events', 'source IN {source:Array(String)}', { source: SAMPLE_DATA_SOURCES });
  // Remove only identities whose raw rows were intentionally deleted, while writers remain excluded.
  for (let offset = 0; offset < removed.length; offset += 1000) {
    const ids = removed.slice(offset, offset + 1000).map((r) => r.event_id);
    const surviving = await rawEventIdentities(clickhouse, projectId, ids);
    await repairEventIndex(clickhouse, projectId, ids, surviving);
    await confirmIngestReceipts(
      projectId,
      [...surviving].map(([eventId, identity]) => ({ eventId, ...identity })),
    );
    const absent = ids.filter((id) => !surviving.has(id));
    if (absent.length) await prisma.ingestReceipt.deleteMany({ where: { projectId, eventId: { in: absent } } });
  }
  await rebuildProjectReadModel(clickhouse, projectId);
  await reconcileDestructiveMaintenance(projectId);
}
export async function loadSampleData(projectId: string) {
  const project = await prisma.project.findUniqueOrThrow({ where: { id: projectId } });
  // Removing the old samples gives no room back, so a refusal after it would leave the project without any.
  await requireEventRoom(project.organizationId, SAMPLE_DATA_EVENTS);
  await removeSampleData(projectId);
  const now = Date.now();
  const prefix = `sample-${randomUUID()}`;
  const actors = ['Lina Haddad', 'Omar Nasser', 'Sara Mansour', 'Yusuf Kareem'];
  const tenants = ['Cedar Courtyard', 'Palm Lantern', 'Saffron Suites'];
  const actions = ['reservation.created', 'reservation.confirmed', 'invoice.issued', 'payment.processed', 'room.updated'];
  const candidates = Array.from({ length: SAMPLE_DATA_EVENTS }, (_, i) => {
    const occurredAt = new Date(now - ((SAMPLE_DATA_EVENTS - 1 - i) / SAMPLE_DATA_EVENTS) * 7 * 86_400_000);
    const reservation = Math.floor(i / 5);
    const step = i % 5;
    const retry = reservation % 17 === 0;
    const failed = retry && step === 3;
    const action = retry && step === 4 ? 'payment.processed' : actions[step];
    const actor = actors[reservation % actors.length];
    const tenant = tenants[reservation % tenants.length];
    const worker = step >= 2 && (step < 4 || retry);
    const changes = [
      { field: 'status', after: 'pending' },
      { field: 'status', before: 'pending', after: 'confirmed' },
      { field: 'invoice.status', before: 'draft', after: 'issued' },
      { field: 'payment.status', before: 'pending', after: failed ? 'failed' : 'paid' },
      retry ? { field: 'payment.status', before: 'failed', after: 'paid' } : { field: 'availability', before: 'available', after: 'reserved' },
    ];
    const input = {
      action,
      occurredAt: occurredAt.toISOString(),
      source: SAMPLE_DATA_SOURCE,
      actor: { id: `sample-user-${reservation % actors.length}`, type: 'user', name: actor },
      tenant: { id: `sample-tenant-${reservation % tenants.length}`, name: tenant },
      executor: {
        id: worker ? 'billing-worker' : 'reservation-api',
        type: worker ? 'worker' : 'api',
        ...(worker ? { jobId: `sample-billing-${reservation}`, attempt: retry && step === 4 ? 2 : 1 } : {}),
      },
      targets:
        step === 4 && !retry
          ? [{ type: 'room', id: `sample-room-${reservation}`, name: `Room ${reservation}` }]
          : [{ type: 'reservation', id: `sample-reservation-${reservation}`, name: `Reservation ${reservation}` }],
      outcome: failed ? 'failure' : 'success',
      severity: failed ? 'warning' : 'info',
      description: `${actor} ${action?.replace('.', ' ')} at ${tenant}`,
      context: { operationId: `sample-operation-${reservation}`, ...(step ? { parentEventId: `${prefix}-${i - 1}` } : {}) },
      id: `${prefix}-${i}`,
      changes: [changes[step]],
      metadata: { channel: i % 2 ? 'web' : 'mobile' },
    };
    const event = normalizeEvent(input, { projectId, receivedAt: new Date(now), sdk: 'logbird-sample' });
    if (!event.ok) throw new Error(event.reason);
    return { index: i, input, row: event.row };
  });
  const result = await insertImmutableEvents(projectId, project.organizationId, candidates);
  if (result.rejected.length) throw new ApiError(503, 'ingest_unavailable', 'Sample events were rejected; retry loading sample data.');
  return { inserted: result.ids.length };
}
