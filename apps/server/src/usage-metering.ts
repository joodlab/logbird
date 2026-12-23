import type { QuotaExceededDetails } from '@logbird/contracts';
import {
  addRequestCounts,
  admitQuery,
  eventUsage,
  lockEventQuota,
  type MonthlyLimits,
  monthStart,
  nextMonth,
  type Prisma,
  type RequestCounts,
  workspaceLimits,
} from '@logbird/database';
import { createMiddleware } from 'hono/factory';
import { env } from './env';
import { ApiError } from './errors';
import type { AppEnv } from './types';

/** Null, the default, is unlimited: a self-hosted server never refuses work for usage unless its operator asks for it. */
export const defaultLimits: MonthlyLimits = { events: env.WORKSPACE_MONTHLY_EVENT_LIMIT ?? null, queries: env.WORKSPACE_MONTHLY_QUERY_LIMIT ?? null };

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
 */
export async function withEventQuota<T>(
  tx: Prisma.TransactionClient,
  organizationId: string,
  projectId: string,
  acceptedAt: Date,
  claim: () => Promise<{ result: T; added: number }>,
) {
  // Workspace audit streams are Logbird's own records: neither counted nor limited.
  const limit = projectId.startsWith('ws:') ? null : (await workspaceLimits(organizationId, defaultLimits, tx)).events.limit;
  if (limit === null) return (await claim()).result;
  await lockEventQuota(tx, organizationId);
  const { result, added } = await claim();
  if (!added) return result;
  const month = monthStart(acceptedAt);
  const { confirmed, unsettled } = await eventUsage(organizationId, month, tx);
  if (confirmed + unsettled > limit) {
    requestCounts.add(organizationId, { refusedEvents: added });
    throw quotaExceeded(
      { metric: 'events', limit, used: confirmed + unsettled - added, requested: added },
      nextMonth(month),
      acceptedAt,
      confirmed + added <= limit,
    );
  }
  return result;
}

/**
 * Counts one request that reads event data, before it runs. With a limit, counting and admission are one Postgres
 * statement, and a failure refuses the request as retryable. Without one, counts are added in memory and written every
 * few seconds, so a read waits for no write.
 */
async function countQuery(organizationId: string) {
  const unavailable = () => new ApiError(503, 'usage_unavailable', 'Usage limits cannot be checked. Retry shortly.', undefined, 5);
  const { limit } = (
    await workspaceLimits(organizationId, defaultLimits).catch(() => {
      throw unavailable();
    })
  ).queries;
  if (limit === null) return requestCounts.add(organizationId, { queries: 1 });
  const { admitted, resetsAt } = await admitQuery(organizationId, limit).catch(() => {
    throw unavailable();
  });
  if (admitted) return;
  requestCounts.add(organizationId, { refusedQueries: 1 });
  throw quotaExceeded({ metric: 'queries', limit, used: limit, requested: 1 }, resetsAt, new Date());
}

/** Mount after the project is set and rate limits passed. */
export const meterQuery = createMiddleware<AppEnv>(async (c, next) => {
  await countQuery(c.get('project').organizationId);
  await next();
});

const CONSOLE_QUERY =
  /^\/api\/projects\/[^/]+\/(?:events|live|histogram|facets|overview|entities|suggest|fields|operations|export|alerts\/preview)(?:\/|$)/;
/** The console mounts one middleware for all project routes; only those that read event data count. */
export const meterConsoleQuery = createMiddleware<AppEnv>(async (c, next) => {
  if (['GET', 'HEAD'].includes(c.req.method) && CONSOLE_QUERY.test(c.req.path)) await countQuery(c.get('project').organizationId);
  await next();
});

const EMPTY: RequestCounts = { queries: 0, refusedQueries: 0, refusedEvents: 0, rateLimitedRequests: 0 };
/**
 * Request counts waiting to be written. A failed write keeps them for the next one. A process that stops abruptly
 * loses at most one interval, which is why these figures are reported as `at_least`.
 */
export function createRequestCounts({ write = addRequestCounts, intervalMs = 5000 } = {}) {
  const waiting = new Map<string, RequestCounts>();
  let flushing: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const add = (organizationId: string, counts: Partial<RequestCounts>) => {
    const total = waiting.get(organizationId) ?? { ...EMPTY };
    for (const key of Object.keys(counts) as (keyof RequestCounts)[]) total[key] += counts[key] ?? 0;
    waiting.set(organizationId, total);
    timer ??= setTimeout(() => void flush(), intervalMs).unref();
  };
  const writeAll = async () => {
    clearTimeout(timer);
    timer = undefined;
    const batch = [...waiting];
    waiting.clear();
    let failed = false;
    for (const [organizationId, counts] of batch) {
      try {
        await write(organizationId, counts);
      } catch {
        failed = true;
        add(organizationId, counts);
      }
    }
    if (failed) console.error(JSON.stringify({ level: 'error', event: 'usage.request_counts_failed' }));
  };
  const flush = async () => {
    await flushing;
    flushing = writeAll().finally(() => {
      flushing = undefined;
    });
    await flushing;
  };
  return { add, flush };
}
export const requestCounts = createRequestCounts();
