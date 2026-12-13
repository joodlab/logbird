/** How long one dependency may take to answer a health probe before it counts as down (#171). */
export const READINESS_TIMEOUT_MS = 2000;
/** A probe still unanswered after this long is abandoned, so one lost reply cannot report a dependency down forever. */
export const READINESS_STALE_MS = 30_000;

export class ReadinessTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`No answer within ${timeoutMs} ms`);
    this.name = 'ReadinessTimeoutError';
  }
}

/**
 * Wraps a dependency probe so every caller gets an answer within `timeoutMs`, whatever the dependency does.
 *
 * Callers that arrive while a probe is still unanswered share it instead of starting another: a hung dependency holds
 * one pending command, not one per health request (a Redis client queues commands while it reconnects, and a database
 * pool has few connections). A probe that outlives `staleMs` is replaced on the next call.
 */
export function boundedProbe<T>(run: () => PromiseLike<T> | T, { timeoutMs = READINESS_TIMEOUT_MS, staleMs = READINESS_STALE_MS } = {}) {
  let pending: { result: Promise<T>; startedAt: number } | undefined;
  return (): Promise<T> => {
    if (!pending || Date.now() - pending.startedAt >= staleMs) {
      const started: { result: Promise<T>; startedAt: number } = {
        startedAt: Date.now(),
        result: Promise.resolve()
          .then(run)
          .finally(() => {
            if (pending === started) pending = undefined;
          }),
      };
      // An abandoned probe may still fail later, with nobody waiting.
      started.result.catch(() => undefined);
      pending = started;
    }
    const { result } = pending;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ReadinessTimeoutError(timeoutMs)), timeoutMs);
      result.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  };
}

/** Statuses in which an ioredis client is not connected and is not making its first connection either. */
const REDIS_DISCONNECTED = new Set(['reconnecting', 'close', 'end']);
/**
 * PING on a client that queues commands while it reconnects (BullMQ needs `maxRetriesPerRequest: null`): a
 * disconnected client fails at once and nothing is queued. A first connection in progress still gets its PING.
 */
export function redisPing(connection: { status: string; ping: () => PromiseLike<unknown> }) {
  if (REDIS_DISCONNECTED.has(connection.status)) throw new Error('Redis is not connected');
  return connection.ping();
}

/** True when the probe answered in time, false when it failed or timed out. */
export const isUp = (probe: () => Promise<unknown>) =>
  probe().then(
    () => true,
    () => false,
  );
