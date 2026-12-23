// The packed outbox, SDK delivery and investigation entry points, one after the other: an event is stored with a business
// write, sent as the stored bytes, read back, and used to rebuild the record. The database and the server are stand-ins;
// packages/integrations/outbox/test and apps/server/src/producer-outbox.integration.test.ts use the real ones.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { commitMetadata, createEvidence, reconstruct } from '@logbird/investigation';
import { collectEvidence } from '@logbird/investigation/collect';
import { executeRecovery, planRecovery, type RecoveryHost } from '@logbird/investigation/recovery';
import { createOutbox, OutboxError, outboxSchemaSql, type PgClient } from '@logbird/outbox';
import type { EventInput } from '@logbird/sdk';
import { deliverEvents, type PreparedEvent, samePayload } from '@logbird/sdk/delivery';
import type { AuditEvent } from '@logbird/sdk/read';

assert.match(outboxSchemaSql('audit.logbird_outbox'), /^CREATE TABLE "audit"\."logbird_outbox"/);

/** Stands in for a `pg` client inside a transaction: keeps the rows of the outbox's INSERT. */
const rows: PreparedEvent[] = [];
const transaction: PgClient = {
  query: async (_text, values) => {
    const inserted = JSON.parse(values[0] ?? '[]') as PreparedEvent[];
    rows.push(...inserted);
    return { rows: [{ rows: JSON.stringify(inserted.map(({ id }) => ({ id }))) }] };
  },
};
const outbox = createOutbox({ db: transaction, name: 'bookings', defaults: { environment: 'production', tenant: { id: 'biz_harbor' } } });
const booking = { type: 'booking', id: 'bkg_501' };
const committed = (version: number, at: string, event: Partial<EventInput>): EventInput => ({
  id: `evt_v${version}`,
  occurredAt: at,
  action: version === 1 ? 'booking.created' : 'booking.updated',
  targets: [booking],
  metadata: {
    commit: {
      record: booking,
      state: 'committed',
      at,
      version,
      ...(version === 1 ? { effect: 'create' } : { previousVersion: version - 1 }),
      changesComplete: true,
      omittedMeansNotSet: true,
    },
  },
  ...event,
});
await outbox.enqueue(
  transaction,
  committed(1, '2026-11-02T09:00:00.000Z', { changes: [{ field: 'total', after: 540 }] }),
  committed(2, '2026-11-02T10:00:00.000Z', { changes: [{ field: 'total', before: 540, after: 54 }] }),
);
const pool: PgClient & { totalCount: number } = { ...transaction, totalCount: 1 };
await assert.rejects(
  outbox.enqueue(pool, { action: 'booking.updated' }),
  (error) => error instanceof OutboxError && error.code === 'transaction_required',
);
console.log('ok: the outbox stores events in the open transaction and refuses a pool');

/** The parts of an ingested event this check reads back, as Logbird returns them. */
const flatten = (value: unknown, path: string): [string, string][] =>
  value !== null && typeof value === 'object'
    ? Object.entries(value).flatMap(([key, item]) => flatten(item, `${path}.${key}`))
    : [[path, String(value)]];
const side = (value: unknown) =>
  value === undefined
    ? { text: '', kind: 'absent' as const }
    : { text: String(value), kind: typeof value === 'number' ? ('number' as const) : ('string' as const) };
const stored = (body: string): AuditEvent => {
  const sent = JSON.parse(body) as EventInput & { id: string; occurredAt: string };
  return {
    id: sent.id,
    projectId: 'prj_fictional',
    timestamp: sent.occurredAt,
    receivedAt: sent.occurredAt,
    environment: 'production',
    action: sent.action,
    category: 'booking',
    outcome: 'success',
    severity: 'info',
    description: '',
    actor: null,
    impersonator: null,
    executor: null,
    tenant: { id: 'biz_harbor', name: '' },
    source: null,
    targets: [{ ...booking, name: '' }],
    changes: (sent.changes ?? []).map(({ field, before, after }) => ({
      field,
      before: side(before).text,
      after: side(after).text,
      beforeKind: side(before).kind,
      afterKind: side(after).kind,
    })),
    context: { operationId: '', parentEventId: '', requestId: '', traceId: '', ip: '', userAgent: '' },
    attributes: Object.fromEntries(flatten(sent.metadata, 'metadata')),
    conformance: 0,
    schemaVersion: '',
    sdk: '',
  };
};
let received = '';
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://stand-in');
  const reply = (status: number, body: unknown) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  if (request.method === 'POST') {
    for await (const chunk of request) received += String(chunk);
    const { events } = JSON.parse(received) as { events: { id: string }[] };
    return reply(202, { accepted: events.length, ids: events.map(({ id }) => id), rejected: [] });
  }
  const events = rows.map(({ body }) => stored(body));
  if (url.pathname === '/v1/project') return reply(200, { retentionDays: 90, oldestEventAt: events[0]?.timestamp });
  const range = { from: url.searchParams.get('from'), to: url.searchParams.get('to') };
  // Only the record read matches; the follow-up reads for effects of these events find nothing.
  const data = url.searchParams.get('q')?.includes('parent:') ? [] : events;
  return reply(200, { data, nextCursor: null, total: data.length, totalExact: true, range, tookMs: 0 });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const attempt = await deliverEvents({ endpoint, apiKey: 'lb_ingest_fictional', timeoutMs: 5000 }, rows);
assert.deepEqual(
  attempt.outcomes.map(({ state }) => state),
  ['delivered', 'delivered'],
);
assert.equal(received, `{"events":[${rows.map(({ body }) => body).join(',')}]}`);
assert.ok(samePayload(rows[0]?.body ?? '', JSON.parse(rows[0]?.body ?? 'null')));
console.log('ok: @logbird/sdk/delivery sends the stored bytes and settles each event');

const scope = { tenant: 'biz_harbor', environment: 'production' };
const collected = await collectEvidence({ endpoint, readKey: 'lb_read_fictional' }, { scope, records: [booking] });
server.close();
const evidence = createEvidence({ ...collected, interpret: commitMetadata });
assert.deepEqual(evidence.issues, []);
const before = reconstruct(evidence, booking, { version: '1' });
assert.equal(before.status, 'complete');
const [total] = before.fields;
assert.ok(total?.status === 'known');
assert.deepEqual(total.value, { kind: 'number', text: '540' });

const current = { version: '2', fields: { total: { kind: 'number', text: '54' } } } as const;
const plan = planRecovery({ evidence, record: booking, reverses: ['2'], restoreTo: { version: '1' }, current });
const host: RecoveryHost<{ id: string }, string> = {
  authorize: async () => ({ allowed: true }),
  readCurrent: async () => current,
  validate: async () => [],
  verifyApproval: async () => assert.fail('a dry run asks for no approval'),
  apply: async () => assert.fail('a dry run writes nothing'),
};
assert.equal((await executeRecovery(host, { plan, principal: { id: 'usr_mina' } })).status, 'ready');
console.log('ok: @logbird/investigation rebuilds the record from those events and plans its recovery');
