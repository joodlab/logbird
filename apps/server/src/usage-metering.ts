import type { QuotaExceededDetails } from '@logbird/contracts';
import {
  addRequestCounts,
  admitQuery,
  anyIngestReceipt,
  databaseClock,
  eventUsage,
  lockEventQuota,
  type LimitPolicy,
  monthStart,
  nextMonth,
  type Prisma,
  type RequestCounts,
  workspaceLimits,
  workspacesWithoutTheirPlan,
} from '@logbird/database';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { env, workspacePlans } from './env';
import { ApiError } from './errors';
import type { AppEnv } from './types';

/** Null, the default, is unlimited: a self-hosted server never refuses work for usage unless its operator asks for it. */
export const limitPolicy: LimitPolicy = {
  defaults: { events: env.WORKSPACE_MONTHLY_EVENT_LIMIT ?? null, queries: env.WORKSPACE_MONTHLY_QUERY_LIMIT ?? null },
  plans: workspacePlans,
};

/** Clients may honour Retry-After literally, and an operator can raise a limit any time: never ask for more than an hour. */
const QUOTA_RETRY_MAX_SECONDS = 3600;
/** Room is only taken by events still in flight, which settle or are released shortly. */
const UNSETTLED_RETRY_SECONDS = 5;

function quotaExceeded(details: Omit<QuotaExceededDetails, 'resetsAt'>, resetsAt: Date, now: Date, freesUpSoon = false) {
  const wait = freesUpSoon ? UNSETTLED_RETRY_SECONDS : Math.min(QUOTA_RETRY_MAX_SECONDS, Math.ceil((resetsAt.getTime() - now.getTime()) / 1000));
  return new ApiError(
    429,
    'quota_exceeded',
    details.metric === 'events'
      ? `This workspace may store ${details.limit} events per month and has ${details.used}. No new event of this request was stored.`
      : `This workspace may run ${details.limit} queries per month and has used them.`,
    { ...details, resetsAt: resetsAt.toISOString() } satisfies QuotaExceededDetails,
    Math.max(1, wait),
  );
}

/**
 * Admits a batch's new receipts against the workspace's monthly event limit, inside the transaction that claims them:
 * `claim` returns how many it added, and refusing rolls all of them back. Claims of one limited workspace run one at a
 * time, so concurrent batches, replicas and projects cannot pass the limit together. Events already accepted are not
 * claimed again, so their retries succeed at the limit. If Postgres is unavailable nothing can be claimed: ingest
 * already answers a retryable 503, and nothing is acknowledged uncounted.
 *
 * `newIds` are the events the claim would add. Once confirmed events alone reach the limit, a batch with new events is
 * refused before it claims anything or waits for the lock: producers retry at the limit, and claiming and rolling back
 * a batch each time slows the other workspaces. Confirmed events never become fewer, so that answer cannot be wrong,
 * unless another request stored the same events meanwhile. Then the exact path decides.
 */
export async function withEventQuota<T>(
  tx: Prisma.TransactionClient,
  organizationId: string,
  projectId: string,
  acceptedAt: Date,
  claim: () => Promise<{ result: T; added: number }>,
  newIds: string[],
) {
  // Workspace audit streams are Logbird's own records: neither counted nor limited.
  const limit = projectId.startsWith('ws:') ? null : (await workspaceLimits(organizationId, limitPolicy, tx)).events.limit;
  if (limit === null) return (await claim()).result;
  const month = monthStart(acceptedAt);
  if (newIds.length) {
    const { confirmed, unsettled } = await eventUsage(organizationId, month, tx);
    if (confirmed >= limit && !(await anyIngestReceipt(projectId, newIds, tx)))
      throw eventsRefused(organizationId, limit, confirmed + unsettled, newIds.length, acceptedAt);
  }
  await lockEventQuota(tx, organizationId);
  const { result, added } = await claim();
  if (!added) return result;
  const { confirmed, unsettled } = await eventUsage(organizationId, month, tx);
  if (confirmed + unsettled > limit)
    throw eventsRefused(organizationId, limit, confirmed + unsettled - added, added, acceptedAt, confirmed + added <= limit);
  return result;
}

/** Counts the refusal and returns the error. */
function eventsRefused(organizationId: string, limit: number, used: number, requested: number, now: Date, freesUpSoon = false) {
  const month = monthStart(now);
  requestCounts.add(organizationId, { refusedEvents: requested }, month);
  return quotaExceeded({ metric: 'events', limit, used, requested }, nextMonth(month), now, freesUpSoon);
}

/**
 * For work that destroys something before it stores events in its place: refuses it while nothing is lost yet. This
 * reserves no room, so the events still pass `withEventQuota`, and senders racing for the last room can still win it.
 */
export async function requireEventRoom(organizationId: string, count: number) {
  const { limit } = (await workspaceLimits(organizationId, limitPolicy)).events;
  if (limit === null) return;
  const now = await databaseClock();
  const { confirmed, unsettled } = await eventUsage(organizationId, monthStart(now));
  if (confirmed + unsettled + count > limit)
    throw eventsRefused(organizationId, limit, confirmed + unsettled, count, now, confirmed + count <= limit);
}

/**
 * A plan that is assigned but not configured limits nothing, which a typing error in WORKSPACE_PLANS can cause for every
 * customer at once. Says so when a server starts. Reports numbers only, and never stops the server.
 */
export async function warnAboutUnconfiguredPlans() {
  if (!env.WORKSPACE_PLANS_ENABLED) return;
  try {
    const workspaces = await workspacesWithoutTheirPlan(workspacePlans.map((plan) => plan.id));
    if (workspaces) console.warn(JSON.stringify({ level: 'warn', event: 'usage.plan_not_configured', workspaces }));
  } catch {
    console.error(JSON.stringify({ level: 'error', event: 'usage.plan_check_failed' }));
  }
}

/**
 * Counts one request that reads event data, before it runs. With a limit, counting and admission are one Postgres
 * statement, and a failure refuses the request as retryable. Without one, counts are added in memory and written every
 * few seconds, so a read waits for no write. Queries this server counted before the limit was set are written first:
 * they use up the limit too.
 */
async function countQuery(organizationId: string) {
  const unavailable = () => new ApiError(503, 'usage_unavailable', 'Usage limits cannot be checked. Retry shortly.', undefined, 5);
  const { limit } = (
    await workspaceLimits(organizationId, limitPolicy).catch(() => {
      throw unavailable();
    })
  ).queries;
  if (limit === null) return requestCounts.add(organizationId, { queries: 1 });
  if (!(await requestCounts.settleQueries(organizationId))) throw unavailable();
  const { admitted, month } = await admitQuery(organizationId, limit).catch(() => {
    throw unavailable();
  });
  if (admitted) return;
  requestCounts.add(organizationId, { refusedQueries: 1 }, month);
  throw quotaExceeded({ metric: 'queries', limit, used: limit, requested: 1 }, nextMonth(month), new Date());
}

/** Mount after the project is set and rate limits passed. */
export const meterQuery = createMiddleware<AppEnv>(async (c, next) => {
  await countQuery(c.get('project').organizationId);
  await next();
});

/**
 * For a console read that `meterConsoleQuery` cannot place: one that is a POST, or that has its own permission. Call it
 * once per request, after the permission check, so that a refused caller is not charged and learns nothing from a limit.
 */
export const chargeQuery = (c: Context<AppEnv>, organizationId = c.get('project').organizationId) => countQuery(organizationId);

const CONSOLE_QUERY =
  /^\/api\/projects\/[^/]+\/(?:events|live|histogram|facets|overview|entities|suggest|fields|operations|export|alerts\/preview)(?:\/|$)/;
/** The console mounts one middleware for all project routes; only those that read event data count. */
export const meterConsoleQuery = createMiddleware<AppEnv>(async (c, next) => {
  if (['GET', 'HEAD'].includes(c.req.method) && CONSOLE_QUERY.test(c.req.path)) await countQuery(c.get('project').organizationId);
  await next();
});

const EMPTY: RequestCounts = { queries: 0, refusedQueries: 0, refusedEvents: 0, rateLimitedRequests: 0 };
/**
 * Request counts waiting to be written, per workspace and the UTC month they were made in (this server's clock, unless
 * the caller knows the database's month). A failed write keeps them, and their month, for the next one. A process that
 * stops abruptly loses what it has not written: a few seconds of counts, or everything since writes began to fail.
 * That is why these figures are reported as `at_least`.
 */
export function createRequestCounts({ write = addRequestCounts, intervalMs = 5000 } = {}) {
  type Waiting = { organizationId: string; month: Date; counts: RequestCounts };
  const waiting = new Map<string, Waiting>();
  /** Taken out of `waiting` and not yet answered. */
  let writing: Waiting[] = [];
  let last = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  const add = (organizationId: string, counts: Partial<RequestCounts>, month = monthStart(new Date())) => {
    const key = `${month.toISOString()} ${organizationId}`;
    const entry = waiting.get(key) ?? { organizationId, month, counts: { ...EMPTY } };
    for (const name of Object.keys(counts) as (keyof RequestCounts)[]) entry.counts[name] += counts[name] ?? 0;
    waiting.set(key, entry);
    timer ??= setTimeout(() => void flush(), intervalMs).unref();
  };
  const writeAll = async () => {
    clearTimeout(timer);
    timer = undefined;
    writing = [...waiting.values()];
    waiting.clear();
    const lost = { failed: 0, uncertain: 0 };
    while (writing[0]) {
      const { organizationId, month, counts } = writing[0];
      const outcome = await write(organizationId, month, counts).catch(() => 'failed' as const);
      writing.shift();
      if (outcome === 'failed') add(organizationId, counts, month);
      if (outcome !== 'written') lost[outcome] += 1;
    }
    if (lost.failed || lost.uncertain) console.error(JSON.stringify({ level: 'error', event: 'usage.request_counts_failed', ...lost }));
  };
  /** Resolves once everything added before the call was tried. */
  const flush = () => {
    last = last.then(writeAll);
    return last;
  };
  const hasQueries = (organizationId: string) =>
    [...waiting.values(), ...writing].some((entry) => entry.organizationId === organizationId && entry.counts.queries > 0);
  /** Whether every query counted here for a workspace is in Postgres, after trying to write those that are not. */
  const settleQueries = async (organizationId: string) => {
    if (hasQueries(organizationId)) await flush();
    return !hasQueries(organizationId);
  };
  return { add, flush, settleQueries };
}
export const requestCounts = createRequestCounts();
