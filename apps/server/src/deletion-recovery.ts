import { createHash } from 'node:crypto';
import { prisma } from '@logbird/database';
import { z } from 'zod';
import { replayAccountDeletion } from './account-deletion';
import { maintenanceClickhouse } from './clickhouse';
import { captureDeletions } from './deletion-inventory';
import { assertScratchServices, findOrphanedStreams } from './orphans';
import { projectScopedTables } from './project-emptiness';
import { requestWorkspaceDeletion, runWorkspaceDeletion } from './workspace-deletion';

const id = z.string().min(1);
const timestamp = z.iso.datetime({ precision: 3 }).transform((value) => new Date(value));
const inventory = z.strictObject({
  workspaces: z.array(z.strictObject({ id, organizationId: id, requestedById: id, requestedAt: timestamp })),
  accounts: z.array(z.strictObject({ userId: id, deletedAt: timestamp })),
});

async function checkStores() {
  assertScratchServices();
  const postgres = new URL(process.env.DATABASE_URL ?? '');
  const clickhouse = new URL(process.env.CLICKHOUSE_URL ?? '');
  const [pg] = await prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
  const ch = (await (await maintenanceClickhouse.query({ query: 'SELECT currentDatabase()', format: 'TabSeparatedRaw' })).text()).trim();
  if (pg?.name !== postgres.pathname.slice(1) || ch !== process.env.CLICKHOUSE_DATABASE)
    throw new Error('Connected databases differ from the configured scratch pair.');
  const tables = await projectScopedTables(maintenanceClickhouse);
  const required = ['events', 'event_ids', 'events_by_minute', 'entities', 'attribute_keys', 'events_lateness_by_hour'];
  if (required.some((table) => !tables.includes(table)) || (await findOrphanedStreams()).length)
    throw new Error('Missing tables or orphaned streams. Check the restore pair and run pnpm orphans before proceeding.');
  return { postgres: `${postgres.host}/${pg.name}`, clickhouse: `${clickhouse.host}/${ch}` };
}

/** Only on a fenced, migrated restore. Confirm the reviewed inventory against this particular pair of databases. */
export async function reconcileDeletions(raw: string, confirm?: string) {
  const { workspaces, accounts } = inventory.parse(JSON.parse(raw));
  const byOrg = new Map(workspaces.map((row) => [row.organizationId, row]));
  const byUser = new Map(accounts.map((row) => [row.userId, row]));
  if (byOrg.size !== workspaces.length || new Set(workspaces.map((row) => row.id)).size !== workspaces.length || byUser.size !== accounts.length)
    throw new Error('Duplicate deletion receipt.');
  const target = await checkStores();

  // An older inventory must not silently omit a deletion already present in the restore.
  const local = await captureDeletions();
  for (const row of local.workspaces) {
    const saved = byOrg.get(row.organizationId);
    if (!saved || row.id !== saved.id || row.requestedById !== saved.requestedById || +row.requestedAt !== +saved.requestedAt)
      throw new Error('Workspace receipts disagree. Check the inventory.');
  }
  for (const row of local.accounts)
    if (byUser.get(row.userId)?.deletedAt.getTime() !== +row.deletedAt) throw new Error('Account receipts disagree. Check the inventory.');

  const restored = await prisma.organization.findMany({
    where: { id: { in: [...byOrg.keys()] } },
    select: { id: true, slug: true },
    orderBy: { id: 'asc' },
  });
  const users = await prisma.user.findMany({ where: { id: { in: [...byUser.keys()] } }, select: { id: true }, orderBy: { id: 'asc' } });
  const plan = { ...target, workspaceIds: restored.map((w) => w.id), userIds: users.map((u) => u.id) };
  const digest = createHash('sha256').update(JSON.stringify(plan)).update(raw).digest('hex');
  if (confirm === undefined) return { ...plan, digest, applied: false };
  if (confirm !== digest) throw new Error('Inventory or restore target changed. Review the dry run again.');

  // Keep the original receipt id. Never import a completed status, project count or lease over restored data.
  for (const workspace of restored) {
    const receipt = byOrg.get(workspace.id)!;
    const request = await requestWorkspaceDeletion({ organizationId: workspace.id, userId: receipt.requestedById, confirm: workspace.slug }, receipt);
    const result = await runWorkspaceDeletion(request.id);
    if (result?.status !== 'completed')
      throw new Error(`Workspace deletion ${request.id} unfinished: ${result?.lastError ?? 'not due'}. Keep traffic fenced.`);
  }
  // A deleted account can be the only owner in the old copy. Workspaces must finish first.
  for (const user of users) await replayAccountDeletion(byUser.get(user.id)!);
  if (
    (await prisma.organization.count({ where: { id: { in: plan.workspaceIds } } })) ||
    (await prisma.user.count({ where: { id: { in: plan.userIds } } }))
  )
    throw new Error('Restored identities remain. Keep traffic fenced.');
  await checkStores();
  return { ...plan, digest, applied: true };
}
