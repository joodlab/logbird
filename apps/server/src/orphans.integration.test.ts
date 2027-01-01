import { randomUUID } from 'node:crypto';
import { deleteAndVerify, purgeProject } from '@logbird/clickhouse';
import { prisma } from '@logbird/database';
import { afterEach, expect, it, vi } from 'vitest';
import { maintenanceClickhouse } from './clickhouse';
import { ingest } from './ingest';
import { assertScratchServices, findOrphanedStreams, removeOrphanedStream } from './orphans';

const organizations: string[] = [];
const streams: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const stream of streams.splice(0)) await purgeProject(maintenanceClickhouse, stream);
  await prisma.organization.deleteMany({ where: { id: { in: organizations.splice(0) } } });
});

/** A fictional workspace with two events in its project and one activity record. */
async function workspace() {
  const org = `qa-orphan-${randomUUID()}`;
  organizations.push(org);
  await prisma.organization.create({ data: { id: org, name: 'QA Orphans', slug: org, createdAt: new Date() } });
  const project = (await prisma.project.create({ data: { organizationId: org, name: 'QA Orphans', slug: org } })).id;
  const activity = `ws:${org}`;
  streams.push(project, activity);
  await ingest(project, [{ action: 'booking.created', actor: { id: 'usr_1' } }, { action: 'booking.updated' }]);
  await ingest(activity, { action: 'project.created' });
  return { org, project, activity };
}
const orphaned = async (ids: string[]) =>
  new Map((await findOrphanedStreams()).filter((s) => ids.includes(s.projectId)).map((s) => [s.projectId, s]));

it('lists what a cascading delete left behind, and removes one confirmed id at a time', async () => {
  const lost = await workspace();
  const kept = await workspace();
  // What better-auth's organization deletion used to do. One stream had also lost its raw events, but not its rollups.
  await prisma.organization.delete({ where: { id: lost.org } });
  const rollupOnly = await workspace();
  await deleteAndVerify(maintenanceClickhouse, rollupOnly.project, 'events');
  await prisma.organization.delete({ where: { id: rollupOnly.org } });
  const ids = [lost, kept, rollupOnly].flatMap((w) => [w.project, w.activity]);

  const before = await orphaned(ids);
  expect([...before.keys()].sort()).toEqual([lost.project, lost.activity, rollupOnly.project, rollupOnly.activity].sort());
  expect(before.get(lost.project)).toMatchObject({ events: 2, tables: { events: 2, event_ids: 2 } });
  expect(before.get(lost.project)?.lastArrival).toBeTruthy();
  expect(before.get(rollupOnly.project)).toMatchObject({ events: 0, firstArrival: null });
  expect(before.get(rollupOnly.project)?.tables.events_by_minute).toBeGreaterThan(0);
  // Looking twice shows the same thing: it is read-only.
  expect(await orphaned(ids)).toEqual(before);

  vi.stubEnv('DATABASE_URL', 'postgresql://localhost/logbird');
  await expect(removeOrphanedStream({ projectId: lost.project, confirm: lost.project, events: 2 })).rejects.toThrow('scratch');
  // Only the name check is stubbed; the ids below are this test's own.
  vi.stubEnv('DATABASE_URL', 'postgresql://localhost/qa_scratch');
  vi.stubEnv('CLICKHOUSE_DATABASE', 'qa_scratch');
  for (const [input, reason] of [
    [{ projectId: lost.project, confirm: undefined, events: 2 }, 'repeat the project id'],
    [{ projectId: lost.project, confirm: lost.activity, events: 2 }, 'repeat the project id'],
    [{ projectId: lost.project, confirm: lost.project, events: 3 }, 'holds 2 events, not 3'],
    [{ projectId: lost.project, confirm: lost.project, events: undefined }, 'holds 2 events'],
    [{ projectId: kept.project, confirm: kept.project, events: 2 }, 'still exists'],
    [{ projectId: kept.activity, confirm: kept.activity, events: 1 }, 'still exists'],
  ] as const)
    await expect(removeOrphanedStream(input)).rejects.toThrow(reason);
  expect(await orphaned(ids)).toEqual(before);

  await removeOrphanedStream({ projectId: lost.project, confirm: lost.project, events: 2 });
  await removeOrphanedStream({ projectId: rollupOnly.project, confirm: rollupOnly.project, events: 0 });
  // Exactly those two. The other orphans wait for their own confirmation.
  expect([...(await orphaned(ids)).keys()].sort()).toEqual([lost.activity, rollupOnly.activity].sort());
  const rows = await maintenanceClickhouse.query({
    query: 'SELECT count() AS n FROM events WHERE project_id={id:String}',
    query_params: { id: kept.project },
    format: 'JSONEachRow',
  });
  expect(Number((await rows.json<{ n: string }>())[0]?.n)).toBe(2);
});

it('only removes from local databases named as scratch', () => {
  const env = { DATABASE_URL: 'postgresql://localhost/a_scratch', CLICKHOUSE_URL: 'http://127.0.0.1:8123', CLICKHOUSE_DATABASE: 'a_scratch' };
  expect(() => assertScratchServices(env)).not.toThrow();
  expect(() => assertScratchServices({ ...env, DATABASE_URL: 'postgres://[::1]:5433/a_scratch?connection_limit=2' })).not.toThrow();
  for (const change of [
    { DATABASE_URL: 'postgresql://db.example.test/a_scratch' },
    { DATABASE_URL: 'postgresql://scratch@localhost/logbird' },
    { DATABASE_URL: 'socket://localhost/a_scratch?db=other' },
    { DATABASE_URL: `${env.DATABASE_URL}?host=db.example.test&port=5433` },
    { DATABASE_URL: `${env.DATABASE_URL}?connection_limit=2&%68ost=localhost` },
    { DATABASE_URL: `${env.DATABASE_URL}?port=5433` },
    { DATABASE_URL: `${env.DATABASE_URL}?database=other` },
    { DATABASE_URL: `${env.DATABASE_URL}?dbname=other` },
    { DATABASE_URL: `${env.DATABASE_URL}?schema=other` },
    { DATABASE_URL: `${env.DATABASE_URL}?options=-csearch_path%3Dother` },
    { PGPORT: '5433' },
    { PGOPTIONS: '-csearch_path=other' },
    { CLICKHOUSE_URL: 'https://clickhouse.example.test' },
    { CLICKHOUSE_URL: `${env.CLICKHOUSE_URL}/other` },
    { CLICKHOUSE_URL: `${env.CLICKHOUSE_URL}?pathname=/other` },
    { CLICKHOUSE_URL: `${env.CLICKHOUSE_URL}?database=other` },
    { CLICKHOUSE_DATABASE: 'logbird' },
    { CLICKHOUSE_DATABASE: undefined },
  ])
    expect(() => assertScratchServices({ ...env, ...change })).toThrow('scratch');
});
