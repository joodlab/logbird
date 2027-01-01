import { Prisma, prisma } from './index';
import { findIngestReceiptsSql, RECEIPT_SEEK_GUARD } from './ingest-receipts';

/**
 * Workspace usage and opt-in monthly limits (#96). Periods are UTC calendar months on the database clock.
 *
 * Events are counted by a trigger in the statement that confirms their receipts (migration
 * 20261223190000_workspace_usage), so the count is exact under retries, crashes and recovery. The functions here read
 * that count and admit work against a limit.
 */
type Db = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw' | 'workspaceLimit' | 'workspacePlan'>;

export type MonthlyLimits = { events: number | null; queries: number | null };
export type LimitSource = 'none' | 'server' | 'plan' | 'workspace';
/** What the operator configured on the server. `plans` is empty unless plans are turned on. */
export type LimitPolicy = { defaults: MonthlyLimits; plans: { id: string; monthlyEvents: number | null; monthlyQueries: number | null }[] };

/**
 * The limits in force, for both metrics from one place: the workspace's own, else its plan, else the server defaults.
 * Null is unlimited. An assigned plan that is not configured counts as no plan.
 */
export async function workspaceLimits(
  organizationId: string,
  { defaults, plans }: LimitPolicy,
  db: Pick<Db, 'workspaceLimit' | 'workspacePlan'> = prisma,
) {
  const own = await db.workspaceLimit.findUnique({ where: { organizationId } });
  const assigned = plans.length ? await db.workspacePlan.findUnique({ where: { organizationId } }) : null;
  const plan = plans.find((candidate) => candidate.id === assigned?.planId) ?? null;
  const set = own ?? plan;
  const pick = (value: bigint | number | null | undefined, fallback: number | null): { limit: number | null; source: LimitSource } => {
    if (value === undefined) return { limit: fallback, source: fallback === null ? 'none' : 'server' };
    return { limit: value === null ? null : Number(value), source: own ? 'workspace' : 'plan' };
  };
  return { events: pick(set?.monthlyEvents, defaults.events), queries: pick(set?.monthlyQueries, defaults.queries), plan };
}

export const monthStart = (at: Date) => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
export const nextMonth = (month: Date) => new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
const day = (at: Date) => at.toISOString().slice(0, 10);

/**
 * Serializes limited claims of one workspace until the caller's transaction ends (seed 5; seeds 0 to 4 are taken by
 * project locks, server admission and capture health). Take it before claiming, so a claim never waits for it while
 * holding a receipt another claim needs. The wait is bounded: past it the request is refused as retryable.
 */
export async function lockEventQuota(tx: Db, organizationId: string) {
  await tx.$executeRaw`SELECT set_config('lock_timeout', '5s', true)`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId}, 5))`;
}

/**
 * Confirmed events of the month plus receipts that may still become events. One statement, so one snapshot: a receipt
 * confirmed meanwhile is in exactly one of the two. Per project, because (projectId, confirmedAt) is the index that
 * finds the few unconfirmed receipts among the many confirmed ones.
 */
export async function eventUsage(organizationId: string, month: Date, db: Pick<Db, '$queryRaw'> = prisma) {
  const [row] = await db.$queryRaw<{ confirmed: number; unsettled: number }[]>`
    SELECT (SELECT coalesce(sum("events"), 0) FROM "WorkspaceEventMonth"
            WHERE "organizationId" = ${organizationId} AND "month" = ${day(month)}::date)::float8 AS confirmed,
      (SELECT coalesce(sum(open.n), 0) FROM "Project" p CROSS JOIN LATERAL (
         SELECT count(*) AS n FROM "IngestReceipt" r
         WHERE r."projectId" = p."id" AND r."confirmedAt" IS NULL
           AND r."receivedAt" >= ${day(month)}::date AND r."receivedAt" < ${day(nextMonth(month))}::date
       ) open WHERE p."organizationId" = ${organizationId})::float8 AS unsettled`;
  return { confirmed: row?.confirmed ?? 0, unsettled: row?.unsettled ?? 0 };
}

/**
 * Whether any of these ids has a receipt by now. Read it after `eventUsage` shows a spent limit: nothing new can be
 * claimed from then on, so ids without a receipt stay without one. The guard keeps every probe on the primary key.
 */
export async function anyIngestReceipt(projectId: string, eventIds: string[], tx: Prisma.TransactionClient) {
  await tx.$executeRaw(RECEIPT_SEEK_GUARD);
  return (await tx.$queryRaw<unknown[]>(Prisma.sql`${findIngestReceiptsSql(projectId, eventIds)} LIMIT 1`)).length > 0;
}

/** Workspaces whose assigned plan is none of these and who have no limits of their own: the server defaults apply to them. */
export async function workspacesWithoutTheirPlan(planIds: string[]) {
  const [row] = await prisma.$queryRaw<{ workspaces: number }[]>`
    SELECT count(*)::int AS workspaces FROM "WorkspacePlan" p
    WHERE NOT p."planId" = ANY(${planIds}::text[])
      AND NOT EXISTS (SELECT 1 FROM "WorkspaceLimit" l WHERE l."organizationId" = p."organizationId")`;
  return row?.workspaces ?? 0;
}

/** Counts one query if the month has room. Compare and increment in one statement: replicas cannot pass the limit together. */
export async function admitQuery(organizationId: string, limit: number, db: Pick<Db, '$queryRaw'> = prisma) {
  const [row] = await db.$queryRaw<{ admitted: boolean; month: Date }[]>`
    WITH period AS (SELECT date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date AS month),
    counted AS (
      INSERT INTO "WorkspaceRequestMonth" AS u ("organizationId", "month", "queries")
      SELECT ${organizationId}, month, 1 FROM period WHERE ${limit}::bigint > 0
      ON CONFLICT ("organizationId", "month") DO UPDATE SET "queries" = u."queries" + 1 WHERE u."queries" < ${limit}::bigint
      RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM counted) AS admitted, month FROM period`;
  if (!row) throw new Error('Query admission returned no row');
  return { admitted: row.admitted, month: row.month };
}

export type RequestCounts = { queries: number; refusedQueries: number; refusedEvents: number; rateLimitedRequests: number };

/**
 * Adds counts to the UTC month they were made in, whenever that is written. A workspace deleted meanwhile is skipped.
 * Throws when nothing was written, so the caller may try again. Returns `uncertain` when only the commit's answer is
 * missing: trying again could count twice, and these figures promise never to be too high.
 */
export async function addRequestCounts(organizationId: string, month: Date, counts: RequestCounts): Promise<'written' | 'uncertain'> {
  let committing = false;
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO "WorkspaceRequestMonth" AS u ("organizationId", "month", "queries", "refusedQueries", "refusedEvents", "rateLimitedRequests")
        SELECT o."id", ${day(month)}::date, ${counts.queries}, ${counts.refusedQueries}, ${counts.refusedEvents}, ${counts.rateLimitedRequests}
        FROM "organization" o WHERE o."id" = ${organizationId}
        ON CONFLICT ("organizationId", "month") DO UPDATE SET
          "queries" = u."queries" + EXCLUDED."queries", "refusedQueries" = u."refusedQueries" + EXCLUDED."refusedQueries",
          "refusedEvents" = u."refusedEvents" + EXCLUDED."refusedEvents",
          "rateLimitedRequests" = u."rateLimitedRequests" + EXCLUDED."rateLimitedRequests"`;
      committing = true;
    });
    return 'written';
  } catch (error) {
    if (committing) return 'uncertain';
    throw error;
  }
}

/** Everything Postgres knows about one workspace's month. */
export async function monthUsage(organizationId: string, month: Date) {
  const [metering, events, requests, days] = await Promise.all([
    prisma.usageMetering.findUnique({ where: { id: 1 } }),
    eventUsage(organizationId, month),
    prisma.workspaceRequestMonth.findUnique({ where: { organizationId_month: { organizationId, month } } }),
    prisma.workspaceEventDay.groupBy({
      by: ['projectId', 'day'],
      where: { organizationId, day: { gte: month, lt: nextMonth(month) } },
      _sum: { events: true },
      orderBy: [{ projectId: 'asc' }, { day: 'asc' }],
    }),
  ]);
  return {
    meteredSince: metering?.startedAt ?? null,
    ...events,
    requests: {
      queries: Number(requests?.queries ?? 0),
      refusedQueries: Number(requests?.refusedQueries ?? 0),
      refusedEvents: Number(requests?.refusedEvents ?? 0),
      rateLimitedRequests: Number(requests?.rateLimitedRequests ?? 0),
    },
    days: days.map((row) => ({ projectId: row.projectId, day: day(row.day), events: Number(row._sum.events ?? 0) })),
  };
}
