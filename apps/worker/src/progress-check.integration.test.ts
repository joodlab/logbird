import { randomUUID } from 'node:crypto';
import { closeProjectLocks, prisma, recordWorkerProgress } from '@logbird/database';
import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { env } from './env';
import { checkWorkerProgress, EXPECTED_JOBS, oldestDueSeconds, RETENTION_LATE_AFTER_SECONDS } from './progress-check';
import { recordProgress } from './progress-record';

/**
 * This suite's own Postgres schema. Worker progress is one row per job for the whole database, so in the configured
 * tables these tests would overwrite what a running worker recorded and see every other project. The connection's
 * search path holds this schema only, and the code under test names its tables unqualified. Prisma's model methods
 * name "public" whatever the search path: use raw SQL here.
 */
const schema = vi.hoisted(() => {
  const name = `qa_progress_${globalThis.crypto.randomUUID().replaceAll('-', '')}`;
  const url = new URL(process.env.DATABASE_URL ?? '');
  url.searchParams.set('options', `-c search_path=${name}`);
  process.env.DATABASE_URL = url.toString();
  return name;
});
const sql = prisma.$executeRaw.bind(prisma);

// Its own queue prefix: other suites and a local worker use the configured one.
const prefix = `{qa-progress-${randomUUID()}}`;
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
const queues: Queue[] = [];
const queue = (name: string) => {
  const created = new Queue(name, { connection: redis, prefix });
  queues.push(created);
  return created;
};
const check = () => checkWorkerProgress({ redis, prefix });
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

beforeAll(async () => {
  await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
  for (const table of ['WorkerProgress', 'Project', 'RetentionRun', 'ProjectSafeguard'])
    await prisma.$executeRawUnsafe(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING ALL)`);
  // Nothing below may run against the configured tables.
  expect(await prisma.$queryRaw`SELECT current_schemas(false)::text AS path`).toEqual([{ path: `{${schema}}` }]);
});
beforeEach(async () => {
  await sql`TRUNCATE "WorkerProgress", "Project", "RetentionRun", "ProjectSafeguard"`;
  for (const { job } of EXPECTED_JOBS) await recordWorkerProgress(job, 'succeeded');
});
afterEach(async () => {
  for (const created of queues.splice(0)) {
    await created.obliterate({ force: true });
    await created.close();
  }
});
afterAll(async () => {
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await redis.quit();
  await closeProjectLocks();
  await prisma.$disconnect();
});

it('notices that consumption stopped while every store is healthy', async () => {
  expect(await check()).toMatchObject({ status: 'ok', retention: { status: 'ok', overdueProjects: 0 } });
  await sql`UPDATE "WorkerProgress" SET "succeededAt" = "succeededAt" - interval '181 seconds' WHERE "job" = 'ingest-receipts.prune'`;
  const report = await check();
  expect(report.status).toBe('late');
  expect(report.jobs.filter((job) => job.status !== 'ok')).toEqual([expect.objectContaining({ job: 'ingest-receipts.prune', status: 'late' })]);
  // A failure is not progress.
  await recordWorkerProgress('ingest-receipts.prune', 'failed');
  expect((await check()).jobs[0]).toMatchObject({ status: 'late', failedSecondsAgo: 0 });
  // A job never seen is unknown, not ok.
  await sql`DELETE FROM "WorkerProgress" WHERE "job" = 'retention.enforce'`;
  expect((await check()).jobs.find((job) => job.job === 'retention.enforce')).toMatchObject({ status: 'unknown', succeededSecondsAgo: null });
});

it('notices that scheduled evidence requests stopped opening while every other job is healthy', async () => {
  const problems = async () => {
    const { status, jobs } = await check();
    return { status, jobs: jobs.filter((job) => job.status !== 'ok') };
  };
  await sql`UPDATE "WorkerProgress" SET "succeededAt" = "succeededAt" - interval '181 seconds' WHERE "job" = 'evidence-schedules.open'`;
  expect(await problems()).toEqual({ status: 'late', jobs: [expect.objectContaining({ job: 'evidence-schedules.open', status: 'late' })] });
  await sql`DELETE FROM "WorkerProgress" WHERE "job" = 'evidence-schedules.open'`;
  expect(await problems()).toEqual({
    status: 'unknown',
    jobs: [expect.objectContaining({ job: 'evidence-schedules.open', status: 'unknown', succeededSecondsAgo: null })],
  });
  // Consumed by a real worker, it is healthy again.
  await queue('ingest-receipts').add('evidence-schedules.open', {});
  const worker = new Worker('ingest-receipts', async () => undefined, { connection: redis, prefix });
  try {
    recordProgress(worker);
    await expect.poll(problems).toEqual({ status: 'ok', jobs: [] });
  } finally {
    await worker.close();
  }
});

it('measures how long due work has waited, with no worker to promote it', async () => {
  const waiting = queue('retention');
  expect(await oldestDueSeconds(redis, prefix, 'retention')).toBe(0);
  await waiting.add('retention.project', {}, { timestamp: Date.now() - 7300_000 });
  await waiting.add('retention.project', {});
  expect(await oldestDueSeconds(redis, prefix, 'retention')).toBeGreaterThanOrEqual(7300);
  expect((await check()).queues.find((entry) => entry.queue === 'retention')).toMatchObject({ status: 'late' });

  // A scheduler's next run stays delayed until a worker promotes it: not due yet, then overdue.
  const scheduled = queue('alert-evaluation');
  await scheduled.add('alert-evaluation', {}, { delay: 60_000 });
  expect(await oldestDueSeconds(redis, prefix, 'alert-evaluation')).toBe(0);
  expect(await oldestDueSeconds(redis, prefix, 'alert-evaluation', Date.now() + 90_000)).toBeGreaterThanOrEqual(29);

  // A promoted hourly job counts from its due time, not from when it was scheduled an hour earlier.
  const hourly = queue('alert-retention');
  await hourly.upsertJobScheduler('alert-retention', { every: 3_600_000 }, { name: 'alert-retention', data: {} });
  expect(await oldestDueSeconds(redis, prefix, 'alert-retention')).toBeLessThanOrEqual(1);
});

it('records a job only once a worker consumed it', async () => {
  await sql`DELETE FROM "WorkerProgress"`;
  const recorded = () =>
    prisma.$queryRaw`SELECT "job", "succeededAt" IS NOT NULL AS succeeded, "failedAt" IS NOT NULL AS failed FROM "WorkerProgress"`;
  const created = queue('alert-email');
  await created.add('alert-email', {});
  await created.add('something-else', {});
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(await recorded()).toEqual([]);
  const worker = new Worker('alert-email', async () => undefined, { connection: redis, prefix });
  recordProgress(worker);
  await expect.poll(recorded).toEqual([{ job: 'alert-email', succeeded: true, failed: false }]);
  await worker.close();
});

const project = async (createdAt: Date, run?: { status: string; finishedSecondsAgo: number }) => {
  const id = randomUUID();
  await sql`INSERT INTO "Project" ("id", "organizationId", "name", "slug", "createdAt", "updatedAt") VALUES (${id}, 'qa', 'QA', ${id}, ${createdAt}, ${createdAt})`;
  if (run) {
    const at = ago(run.finishedSecondsAgo);
    await sql`INSERT INTO "RetentionRun" ("id", "projectId", "retentionDays", "cutoff", "startedAt", "finishedAt", "status")
      VALUES (${randomUUID()}, ${id}, 90, ${at}, ${at}, ${at}, ${run.status})`;
  }
  return id;
};
const old = ago(86_400 * 400);

it('names projects whose retention deadline passed, however the run ended', async () => {
  await project(old, { status: 'completed', finishedSecondsAgo: 60 });
  await project(new Date());
  expect((await check()).retention).toMatchObject({ status: 'ok', overdueProjects: 0, longestOverdue: [] });
  const stale = await project(old, { status: 'completed', finishedSecondsAgo: RETENTION_LATE_AFTER_SECONDS + 60 });
  const failing = await project(old, { status: 'failed', finishedSecondsAgo: 60 });
  const { retention, status } = await check();
  expect(status).toBe('late');
  expect(retention).toMatchObject({ status: 'late', overdueProjects: 2 });
  // Never completed, so overdue since it was created: the longest. Exactly these two: no other project is seen.
  expect(retention.longestOverdue.map((entry) => entry.projectId)).toEqual([failing, stale]);
});

it('does not call a project overdue because its retention is paused, and starts its deadline again at the release', async () => {
  const lateRun = { status: 'completed', finishedSecondsAgo: RETENTION_LATE_AFTER_SECONDS * 10 };
  // A release names two different owners.
  const hold = (projectId: string, kind: string, releasedAt: Date | null) =>
    sql`INSERT INTO "ProjectSafeguard" ("id", "projectId", "kind", "reason", "createdById", "createdByName", "createdAt", "releaseRequestedById", "releasedById", "releasedAt")
      VALUES (${randomUUID()}, ${projectId}, ${kind}, 'QA', 'qa', 'QA', ${old}, 'qa-one', ${releasedAt && 'qa-two'}, ${releasedAt})`;
  const held = await project(old, lateRun);
  await hold(held, 'retention_pause', ago(86_400));
  await hold(held, 'retention_pause', null);
  await hold(await project(old, lateRun), 'retention_pause', ago(60));
  expect((await check()).retention).toMatchObject({ status: 'ok', overdueProjects: 0, longestOverdue: [] });
  // Released long enough ago, or held by a safeguard that does not stop retention: overdue like any other project.
  const released = await project(old, lateRun);
  await hold(released, 'retention_pause', ago(RETENTION_LATE_AFTER_SECONDS + 60));
  const locked = await project(old, lateRun);
  await hold(locked, 'retention_lock', null);
  const { retention } = await check();
  expect(retention.longestOverdue.map((entry) => entry.projectId)).toEqual([locked, released]);
  expect(retention.longestOverdue[1]?.secondsAgo).toBeLessThan(RETENTION_LATE_AFTER_SECONDS + 120);
});

it('answers unknown, in bounded time, when Redis cannot be reached', async () => {
  const unreachable = new Redis({ host: '127.0.0.1', port: 1, maxRetriesPerRequest: null, lazyConnect: true });
  unreachable.on('error', () => undefined);
  const started = Date.now();
  const report = await checkWorkerProgress({ redis: unreachable, prefix, timeoutMs: 500 });
  unreachable.disconnect();
  expect(Date.now() - started).toBeLessThan(3000);
  expect(report.queues.every((entry) => entry.status === 'unknown' && entry.oldestDueSeconds === null)).toBe(true);
  expect(report.status).not.toBe('ok');
});
