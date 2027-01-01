import { CLICKHOUSE_PLAIN_READ, pendingProjectMutations } from '@logbird/clickhouse';
import { prisma, withProjectLock } from '@logbird/database';
import { maintenanceClickhouse, purgeProjectEvents, settleProjectInserts, stopMaintenance } from './clickhouse';
import { projectHasNoStoredRows, projectScopedTables, quoteIdentifier } from './project-emptiness';

/**
 * Events whose project or workspace no longer exists in Postgres (#373). Workspaces deleted through better-auth, before
 * that was closed, left theirs behind, and retention never visits a project without a row.
 */
export interface OrphanedStream {
  projectId: string;
  /** Rows per ClickHouse table. A partial purge can leave rollup rows without events. */
  tables: Record<string, number>;
  events: number;
  firstArrival: string | null;
  lastArrival: string | null;
}

async function rows<T>(query: string, query_params: Record<string, unknown> = {}) {
  const result = await maintenanceClickhouse.query({ query, query_params, format: 'JSONEachRow', clickhouse_settings: CLICKHOUSE_PLAIN_READ });
  return result.json<T>();
}

/** Which of these stored project ids still belong to a project or a workspace. */
async function ownedStreams(ids: string[]) {
  const [projects, workspaces] = await Promise.all([
    prisma.project.findMany({ where: { id: { in: ids } }, select: { id: true } }),
    prisma.organization.findMany({
      where: { id: { in: ids.filter((id) => id.startsWith('ws:')).map((id) => id.slice(3)) } },
      select: { id: true },
    }),
  ]);
  return new Set([...projects.map((p) => p.id), ...workspaces.map((w) => `ws:${w.id}`)]);
}

/** Read-only. Counts stored rows, including ones a pending DELETE hides. */
export async function findOrphanedStreams(): Promise<OrphanedStream[]> {
  const found = new Map<string, OrphanedStream>();
  for (const table of await projectScopedTables(maintenanceClickhouse))
    for (const { id, n } of await rows<{ id: string; n: string }>(
      `SELECT project_id AS id, count() AS n FROM ${quoteIdentifier(table)} GROUP BY id`,
    )) {
      const stream = found.get(id) ?? { projectId: id, tables: {}, events: 0, firstArrival: null, lastArrival: null };
      stream.tables[table] = Number(n);
      found.set(id, stream);
    }
  // Postgres second: a project created while ClickHouse was being read must not look orphaned.
  const known = new Set<string>();
  const ids = [...found.keys()];
  for (let i = 0; i < ids.length; i += 1000) for (const id of await ownedStreams(ids.slice(i, i + 1000))) known.add(id);
  const orphans = [...found.values()].filter((stream) => !known.has(stream.projectId));
  for (const stream of orphans) {
    stream.events = stream.tables.events ?? 0;
    if (!stream.events) continue;
    const [range] = await rows<{ first: string; last: string }>(
      'SELECT toString(min(received_at)) AS first, toString(max(received_at)) AS last FROM events WHERE project_id={id:String}',
      { id: stream.projectId },
    );
    stream.firstArrival = range?.first ?? null;
    stream.lastArrival = range?.last ?? null;
  }
  return orphans.sort((a, b) => b.events - a.events || a.projectId.localeCompare(b.projectId));
}

/** Removal is for isolated test databases only: both services local, both databases named as scratch. */
export function assertScratchServices(env: NodeJS.ProcessEnv = process.env) {
  const postgres = URL.parse(env.DATABASE_URL ?? '');
  const clickhouse = URL.parse(env.CLICKHOUSE_URL ?? '');
  const local = ['localhost', '127.0.0.1', '[::1]'];
  const scratch = /^[\w-]*scratch[\w-]*$/;
  // pg accepts routing overrides in the query string. ClickHouse reads the database from the path
  // and accepts request-path overrides. Only allow options that cannot redirect either client.
  if (
    !postgres ||
    !['postgres:', 'postgresql:'].includes(postgres.protocol) ||
    !local.includes(postgres.hostname) ||
    !scratch.test(postgres.pathname.slice(1)) ||
    (!postgres.port && env.PGPORT) ||
    env.PGOPTIONS ||
    [...postgres.searchParams.keys()].some((key) => !['connection_limit', 'sslmode', 'application_name'].includes(key)) ||
    !clickhouse ||
    !['http:', 'https:'].includes(clickhouse.protocol) ||
    !local.includes(clickhouse.hostname) ||
    clickhouse.pathname !== '/' ||
    clickhouse.search ||
    !scratch.test(env.CLICKHOUSE_DATABASE ?? '')
  )
    throw new Error('Refusing: use local scratch databases without routing overrides.');
  return { postgres, clickhouse };
}

/**
 * Removes one orphaned stream through the same lock, settle and purge as project deletion. Everything the dry run said is
 * checked again under the lock: that nothing owns the id, and that it holds exactly the number of events confirmed.
 */
export async function removeOrphanedStream(input: { projectId: string; confirm: string | undefined; events: number | undefined }) {
  assertScratchServices();
  const { projectId } = input;
  if (input.confirm !== projectId) throw new Error('Refusing: --confirm must repeat the project id exactly.');
  await withProjectLock(projectId, async () => {
    if ((await ownedStreams([projectId])).size) throw new Error(`Refusing: ${projectId} still exists in Postgres.`);
    if (await prisma.exportLease.count({ where: { projectId, expiresAt: { gt: new Date() } } }))
      throw new Error(`Refusing: an export of ${projectId} is running.`);
    await stopMaintenance(projectId);
    await settleProjectInserts(projectId);
    const [stored] = await rows<{ n: string }>('SELECT count() AS n FROM events WHERE project_id={id:String}', { id: projectId });
    const events = Number(stored?.n ?? 0);
    if (events !== input.events) throw new Error(`Refusing: ${projectId} holds ${events} events, not ${input.events}. Run the dry run again.`);
    await purgeProjectEvents(projectId, { settled: true });
    if ((await pendingProjectMutations(maintenanceClickhouse, projectId)).length || !(await projectHasNoStoredRows(maintenanceClickhouse, projectId)))
      throw new Error(`ClickHouse has not finished deleting ${projectId}. Run the same command again.`);
  });
}
