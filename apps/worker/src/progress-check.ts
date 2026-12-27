import { overdueRetention, workerProgress } from '@logbird/database';
import type { Redis } from 'ioredis';

/**
 * Is the worker doing its job? (#55) Answered from what it leaves behind (consumed jobs in Postgres, queues in Redis,
 * retention runs), so it works with no worker running. A figure that cannot be read is `unknown`, never `ok`.
 */
export type ProgressStatus = 'ok' | 'late' | 'unknown';

const MINUTE = 60;
const HOUR = 3600;
/**
 * Scheduled jobs and how old their last success may be. `ingest-receipts.prune` runs every minute on a queue no slow
 * work shares, for at most 20 seconds: it is the heartbeat. Hourly jobs may miss one run. Receipt-index compaction is
 * left out: it is optional maintenance that logs its own outcome.
 */
export const EXPECTED_JOBS = [
  { queue: 'ingest-receipts', job: 'ingest-receipts.prune', lateAfterSeconds: 3 * MINUTE },
  { queue: 'ingest-receipts', job: 'evidence-schedules.open', lateAfterSeconds: 3 * MINUTE },
  { queue: 'ingest-receipts', job: 'auth-records.sweep', lateAfterSeconds: 2 * HOUR },
  { queue: 'retention', job: 'retention.enforce', lateAfterSeconds: 2 * HOUR },
  { queue: 'webhook-discovery', job: 'webhook-discovery', lateAfterSeconds: 10 * MINUTE },
  { queue: 'webhook-delivery', job: 'webhook-delivery', lateAfterSeconds: 10 * MINUTE },
  { queue: 'webhook-notices', job: 'webhook-notices', lateAfterSeconds: 10 * MINUTE },
  { queue: 'webhook-retention', job: 'webhook-retention', lateAfterSeconds: 10 * MINUTE },
  { queue: 'alert-evaluation', job: 'alert-evaluation', lateAfterSeconds: 10 * MINUTE },
  { queue: 'alert-email', job: 'alert-email', lateAfterSeconds: 10 * MINUTE },
  { queue: 'alert-retention', job: 'alert-retention', lateAfterSeconds: 2 * HOUR },
] as const;
/** How long a due job may wait. Project retention waits behind an hourly sweep, so its queue gets the sweep's time. */
const QUEUES = [...new Set(EXPECTED_JOBS.map((expected) => expected.queue))].map((queue) => ({
  queue,
  lateAfterSeconds: queue === 'retention' ? 2 * HOUR : 10 * MINUTE,
}));
/** Expired events are due for deletion within the hourly sweep; three hours means two sweeps did not finish the project. */
export const RETENTION_LATE_AFTER_SECONDS = 3 * HOUR;

/** When a job was due. A scheduled job's id ends in its due time; any other was due when it was added. */
function dueAt(id: string, addedAt: string | null) {
  const scheduled = id.match(/^repeat:.+:(\d{13})$/)?.[1];
  return Number(scheduled ?? addedAt ?? Number.NaN);
}

/**
 * Seconds the oldest due job of a queue has waited, 0 when none is due. BullMQ promotes delayed jobs only while a
 * worker runs, so with the worker down an overdue job is still in the delayed set, scored by due time × 4096.
 */
export async function oldestDueSeconds(redis: Redis, prefix: string, queue: string, now = Date.now()) {
  const key = (name: string) => `${prefix}:${queue}:${name}`;
  const [waiting, paused, prioritized, delayed] = await Promise.all([
    redis.lrange(key('wait'), -1, -1),
    redis.lrange(key('paused'), -1, -1),
    redis.zrange(key('prioritized'), 0, 0),
    redis.zrange(key('delayed'), 0, 0, 'WITHSCORES'),
  ]);
  const due: number[] = [];
  // A marker entry ("0:…") is not a job.
  for (const id of [...waiting, ...paused, ...prioritized].filter((entry) => !entry.startsWith('0:')))
    due.push(dueAt(id, await redis.hget(key(id), 'timestamp')));
  if (delayed[1]) due.push(Math.floor(Number(delayed[1]) / 4096));
  // A job removed between the two reads has no time left to compare: it is no longer waiting.
  const oldest = Math.min(...due.filter(Number.isFinite), now);
  return Math.floor((now - oldest) / 1000);
}

async function within<T>(work: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out')), timeoutMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const late = (seconds: number | null, limit: number): ProgressStatus => (seconds === null ? 'unknown' : seconds > limit ? 'late' : 'ok');
const worst = (statuses: ProgressStatus[]): ProgressStatus => (statuses.includes('late') ? 'late' : statuses.includes('unknown') ? 'unknown' : 'ok');

export async function checkWorkerProgress({ redis, prefix, timeoutMs = 5000 }: { redis: Redis; prefix: string; timeoutMs?: number }) {
  // A disconnected client would queue the commands until it reconnects.
  const reachable = !['reconnecting', 'close', 'end'].includes(redis.status);
  const [progress, retention, waits] = await Promise.all([
    within(workerProgress(), timeoutMs),
    within(overdueRetention(RETENTION_LATE_AFTER_SECONDS), timeoutMs),
    reachable ? within(Promise.all(QUEUES.map(({ queue }) => oldestDueSeconds(redis, prefix, queue))), timeoutMs) : null,
  ]);
  const jobs = EXPECTED_JOBS.map(({ job, lateAfterSeconds }) => {
    const seen = progress?.find((row) => row.job === job);
    const succeededSecondsAgo = seen?.succeededSecondsAgo ?? null;
    const failedSecondsAgo = seen?.failedSecondsAgo ?? null;
    return { job, status: late(succeededSecondsAgo, lateAfterSeconds), succeededSecondsAgo, failedSecondsAgo, lateAfterSeconds };
  });
  const queues = QUEUES.map(({ queue, lateAfterSeconds }, index) => {
    const seconds = waits?.[index] ?? null;
    return { queue, status: late(seconds, lateAfterSeconds), oldestDueSeconds: seconds, lateAfterSeconds };
  });
  const deadlines = {
    status: (retention === null ? 'unknown' : retention.total ? 'late' : 'ok') as ProgressStatus,
    overdueProjects: retention?.total ?? null,
    longestOverdue: retention?.projects ?? [],
    lateAfterSeconds: RETENTION_LATE_AFTER_SECONDS,
  };
  return { status: worst([...jobs, ...queues, deadlines].map((part) => part.status)), jobs, queues, retention: deadlines };
}
export type WorkerProgressReport = Awaited<ReturnType<typeof checkWorkerProgress>>;
