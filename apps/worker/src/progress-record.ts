import { recordWorkerProgress } from '@logbird/database';
import type { Worker } from 'bullmq';
import { EXPECTED_JOBS } from './progress-check';

/** Some jobs run every second; the check needs minutes. */
const WRITE_INTERVAL_MS = 30_000;
const expected = new Set<string>(EXPECTED_JOBS.map(({ job }) => job));

/** Records the scheduled jobs this worker consumes. A failed write only makes the check look late: it is logged and dropped. */
export function recordProgress(worker: Worker) {
  const written = new Map<string, number>();
  const record = (job: string | undefined, outcome: 'succeeded' | 'failed') => {
    const key = `${job}:${outcome}`;
    if (!job || !expected.has(job) || Date.now() - (written.get(key) ?? Number.NEGATIVE_INFINITY) < WRITE_INTERVAL_MS) return;
    written.set(key, Date.now());
    recordWorkerProgress(job, outcome).catch(() => {
      written.delete(key);
      console.error(JSON.stringify({ level: 'error', event: 'worker.progress_record_failed', job }));
    });
  };
  worker.on('completed', (job) => record(job.name, 'succeeded'));
  worker.on('failed', (job) => record(job?.name, 'failed'));
}
