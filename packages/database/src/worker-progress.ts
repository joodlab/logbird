import { prisma } from './index';

/**
 * Worker progress (#55). A row is written only after a worker consumed the job, so it goes stale when consumption stops
 * for any reason, while every store stays reachable. It lives in Postgres so the check works with no worker running.
 */
export async function recordWorkerProgress(job: string, outcome: 'succeeded' | 'failed') {
  const succeeded = outcome === 'succeeded';
  await prisma.$executeRaw`
    INSERT INTO "WorkerProgress" AS p ("job", "succeededAt", "failedAt")
    SELECT ${job}, CASE WHEN ${succeeded} THEN now END, CASE WHEN NOT ${succeeded} THEN now END
    FROM (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now) clock
    ON CONFLICT ("job") DO UPDATE SET
      "succeededAt" = coalesce(EXCLUDED."succeededAt", p."succeededAt"), "failedAt" = coalesce(EXCLUDED."failedAt", p."failedAt")`;
}

/** Seconds since each job last succeeded and failed, on the database clock. */
export async function workerProgress() {
  return prisma.$queryRaw<{ job: string; succeededSecondsAgo: number | null; failedSecondsAgo: number | null }[]>`
    SELECT "job", floor(extract(epoch FROM now - "succeededAt"))::int AS "succeededSecondsAgo",
      floor(extract(epoch FROM now - "failedAt"))::int AS "failedSecondsAgo"
    FROM "WorkerProgress", (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now) clock`;
}

/**
 * Projects whose retention has not completed for `maxAgeSeconds`, longest first. Every hourly sweep records a completed
 * run for every project, even when nothing expired, so an old one means expired events may still be stored. A new
 * project gets the same time for its first run, and so does a project whose `retention_pause` was released. While a pause
 * holds, no run completes on purpose, so the project is not overdue. A failing repair still shows as a failed job.
 */
export async function overdueRetention(maxAgeSeconds: number, limit = 10) {
  const rows = await prisma.$queryRaw<{ projectId: string; retentionDays: number; secondsAgo: number; total: number }[]>`
    SELECT p."id" AS "projectId", p."retentionDays", floor(extract(epoch FROM now - greatest(coalesce(last."finishedAt", p."createdAt"), pause."releasedAt")))::int AS "secondsAgo",
      (count(*) OVER ())::int AS total
    FROM (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now) clock, "Project" p
    LEFT JOIN LATERAL (
      SELECT "finishedAt" FROM "RetentionRun"
      WHERE "projectId" = p."id" AND "kind" = 'retention' AND "status" = 'completed' ORDER BY "startedAt" DESC LIMIT 1
    ) last ON true
    CROSS JOIN LATERAL (
      SELECT coalesce(bool_or("releasedAt" IS NULL), false) AS held, max("releasedAt") AS "releasedAt"
      FROM "ProjectSafeguard" WHERE "projectId" = p."id" AND "kind" = 'retention_pause'
    ) pause
    WHERE NOT pause.held AND greatest(coalesce(last."finishedAt", p."createdAt"), pause."releasedAt") < now - make_interval(secs => ${maxAgeSeconds}::float8)
    ORDER BY "secondsAgo" DESC, p."id" LIMIT ${limit}`;
  return { total: rows[0]?.total ?? 0, projects: rows.map(({ projectId, retentionDays, secondsAgo }) => ({ projectId, retentionDays, secondsAgo })) };
}
