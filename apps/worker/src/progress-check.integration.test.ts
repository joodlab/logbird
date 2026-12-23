import { randomUUID } from 'node:crypto';
import { closeProjectLocks, prisma, recordWorkerProgress } from '@logbird/database';
import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest';
import { env } from './env';
import { checkWorkerProgress, EXPECTED_JOBS, oldestDueSeconds, RETENTION_LATE_AFTER_SECONDS } from './progress-check';
import { recordProgress } from './progress-record';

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

beforeEach(async () => {
  await prisma.workerProgress.deleteMany();
  for (const { job } of EXPECTED_JOBS) await recordWorkerProgress(job, 'succeeded');
});
afterEach(async () => {
  for (const created of queues.splice(0)) {
    await created.obliterate({ force: true });
    await created.close();
  }
  await prisma.workerProgress.deleteMany();
});
afterAll(async () => {
  await redis.quit();
  await closeProjectLocks();
  await prisma.$disconnect();
});

it('notices that consumption stopped while every store is healthy', async () => {
  expect((await check()).jobs.every((job) => job.status === 'ok')).toBe(true);
  await prisma.workerProgress.update({ where: { job: 'ingest-receipts.prune' }, data: { succeededAt: ago(181) } });
  const report = await check();
  expect(report.status).toBe('late');
  expect(report.jobs.filter((job) => job.status !== 'ok')).toEqual([expect.objectContaining({ job: 'ingest-receipts.prune', status: 'late' })]);
  // A failure is not progress.
  await recordWorkerProgress('ingest-receipts.prune', 'failed');
  expect((await check()).jobs[0]).toMatchObject({ status: 'late', failedSecondsAgo: 0 });
  // A job never seen is unknown, not ok.
  await prisma.workerProgress.delete({ where: { job: 'retention.enforce' } });
  expect((await check()).jobs.find((job) => job.job === 'retention.enforce')).toMatchObject({ status: 'unknown', succeededSecondsAgo: null });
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
  await prisma.workerProgress.deleteMany();
  const created = queue('alert-email');
  await created.add('alert-email', {});
  await created.add('something-else', {});
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(await prisma.workerProgress.count()).toBe(0);
  const worker = new Worker('alert-email', async () => undefined, { connection: redis, prefix });
  recordProgress(worker);
  await expect.poll(() => prisma.workerProgress.findMany()).toEqual([{ job: 'alert-email', succeededAt: expect.any(Date), failedAt: null }]);
  await worker.close();
});

it('names projects whose retention deadline passed, however the run ended', async () => {
  const organizationId = randomUUID();
  await prisma.organization.create({ data: { id: organizationId, slug: organizationId, name: 'QA progress', createdAt: new Date() } });
  try {
    const project = async (name: string, status: string, finishedSecondsAgo: number) => {
      const { id } = await prisma.project.create({ data: { organizationId, name, slug: name, createdAt: ago(86_400 * 400) } });
      const at = ago(finishedSecondsAgo);
      await prisma.retentionRun.create({ data: { projectId: id, retentionDays: 90, cutoff: at, startedAt: at, finishedAt: at, status } });
      return id;
    };
    const fresh = await project('fresh', 'completed', 60);
    const stale = await project('stale', 'completed', RETENTION_LATE_AFTER_SECONDS + 60);
    const failing = await project('failing', 'failed', 60);
    const young = (await prisma.project.create({ data: { organizationId, name: 'new', slug: 'new' } })).id;
    const report = await check();
    const late = report.retention.longestOverdue.map((entry) => entry.projectId);
    expect(report.retention.status).toBe('late');
    // Never completed, so overdue since it was created: the longest.
    expect(late.indexOf(failing)).toBeLessThan(late.indexOf(stale));
    expect(late).toEqual(expect.arrayContaining([failing, stale]));
    expect(late).not.toContain(fresh);
    expect(late).not.toContain(young);
  } finally {
    await prisma.organization.delete({ where: { id: organizationId } });
  }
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
