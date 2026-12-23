import { hasExpiredEvents } from '@logbird/clickhouse';
import { prisma } from '@logbird/database';
import { env } from './env';
import { checkWorkerProgress } from './progress-check';
import { closeRetentionQueue, connection } from './queue';
import { clickhouse } from './retention';

/**
 * Prints the worker-progress report and exits 0 (ok), 1 (late) or 2 (unknown). Run it from a scheduler outside the
 * worker: it needs the stores, not a running worker. For each overdue project it also asks ClickHouse whether expired
 * events are really still stored (null: could not be read).
 */
try {
  await Promise.race([connection.ping(), new Promise((resolve) => setTimeout(resolve, 5000).unref())]).catch(() => undefined);
  const report = await checkWorkerProgress({ redis: connection, prefix: env.BULLMQ_PREFIX });
  const longestOverdue = await Promise.all(
    report.retention.longestOverdue.map(async (project) => ({
      ...project,
      expiredEventsStored: await hasExpiredEvents(clickhouse, project.projectId, new Date(Date.now() - project.retentionDays * 86_400_000)).catch(
        () => null,
      ),
    })),
  );
  console.log(JSON.stringify({ event: 'worker.progress', ...report, retention: { ...report.retention, longestOverdue } }));
  process.exitCode = { ok: 0, late: 1, unknown: 2 }[report.status];
} catch {
  console.error(JSON.stringify({ level: 'error', event: 'worker.progress_check_failed' }));
  process.exitCode = 2;
} finally {
  // An unreachable Redis would hold the queue's close until it reconnects.
  setTimeout(() => process.exit(), 5000).unref();
  await Promise.allSettled([closeRetentionQueue(), clickhouse.close(), prisma.$disconnect()]);
}
