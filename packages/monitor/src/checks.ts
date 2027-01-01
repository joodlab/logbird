import { randomUUID } from 'node:crypto';
import type { CheckId, Config } from './config.ts';

/** `unknown` is a check that could not be evaluated. It never counts as a pass and never as a failure. */
export type Outcome = 'ok' | 'fail' | 'unknown';
/** `reason` is one of a fixed set of codes, never text from a response. */
export interface CheckResult {
  check: CheckId;
  outcome: Outcome;
  reason: string;
  ms: number;
}
export type Fetch = typeof fetch;

const MAX_BODY_BYTES = 64 * 1024;
const DEPENDENCIES = ['postgres', 'clickhouse', 'redis'];

type Answer = { status: number; body: unknown } | { failure: 'timeout' | 'unreachable' | 'redirected' };

/** One bounded request. The body is parsed as JSON when it is small enough, and is otherwise `undefined`. */
async function request(fetchImpl: Fetch, url: URL, timeoutMs: number, init: RequestInit = {}): Promise<Answer> {
  try {
    // A redirect could carry a key to another origin, and an honest deployment answers these paths itself.
    const response = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      return { failure: 'redirected' };
    }
    return { status: response.status, body: await json(response) };
  } catch (error) {
    return { failure: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
  }
}

async function json(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    size += part.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader?.cancel();
      return undefined;
    }
    chunks.push(part.value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

const field = (body: unknown, name: string): unknown =>
  typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[name] : undefined;
const failed = (answer: Answer) => ('failure' in answer ? answer.failure : `http_${answer.status}`);

async function timed(check: CheckId, work: () => Promise<Pick<CheckResult, 'outcome' | 'reason'>>): Promise<CheckResult> {
  const started = performance.now();
  const result = await work();
  return { check, ...result, ms: Math.round(performance.now() - started) };
}
const ok = { outcome: 'ok', reason: 'ok' } as const;
const fail = (reason: string) => ({ outcome: 'fail', reason }) as const;

/** `GET /readyz`: the API answers and reaches Postgres, ClickHouse and Redis. */
export const checkReadiness = (fetchImpl: Fetch, config: Config) =>
  timed('readiness', async () => {
    const answer = await request(fetchImpl, new URL('/readyz', config.baseUrl), config.timeoutMs);
    if ('failure' in answer) return fail(answer.failure);
    if (answer.status === 200) return field(answer.body, 'status') === 'ok' ? ok : fail('invalid_response');
    const checks = field(answer.body, 'checks');
    const down = DEPENDENCIES.filter((name) => field(checks, name) === false);
    return fail(down.length ? `dependency_down:${down.join(',')}` : failed(answer));
  });

/**
 * `GET /readyz?require=worker`: the worker consumed its jobs recently (docs/worker-progress.md). A 200 without the
 * `worker` field comes from a server that ignores the parameter and says nothing about the worker: it is a failure.
 */
export const checkWorker = (fetchImpl: Fetch, config: Config) =>
  timed('worker', async () => {
    const answer = await request(fetchImpl, new URL('/readyz?require=worker', config.baseUrl), config.timeoutMs);
    if ('failure' in answer) return fail(answer.failure);
    const worker = field(answer.body, 'worker');
    if (worker === 'late' || worker === 'unknown') return fail(`worker_${worker}`);
    if (answer.status !== 200) return fail(failed(answer));
    return worker === 'ok' ? ok : fail('invalid_response');
  });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends one fictional event with a random id and reads that id back. `ingest` passes when the event is accepted, `read`
 * when it is returned within `readbackSeconds`. A read that did not happen is `unknown`, never a pass.
 */
export async function checkCanary(fetchImpl: Fetch, config: Config, pollMs = 1000): Promise<CheckResult[]> {
  const keys = config.canary;
  if (!keys) return [];
  const id = randomUUID();
  const ingest = await timed('ingest', async () => {
    const answer = await request(fetchImpl, new URL('/v1/events', config.baseUrl), config.timeoutMs, {
      method: 'POST',
      headers: { Authorization: `Bearer ${keys.ingestKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, action: 'monitor.canary', source: 'logbird-monitor' }),
    });
    if ('failure' in answer) return fail(answer.failure);
    if (answer.status !== 202) return fail(failed(answer));
    const ids = field(answer.body, 'ids');
    return Array.isArray(ids) && ids.includes(id) ? ok : fail('not_accepted');
  });
  if (ingest.outcome !== 'ok') return [ingest, { check: 'read', outcome: 'unknown', reason: 'blocked_by_ingest', ms: 0 }];

  const read = await timed('read', async () => {
    const deadline = performance.now() + config.readbackSeconds * 1000;
    let last = 'not_readable_in_time';
    for (;;) {
      const left = deadline - performance.now();
      if (left <= 0) return fail(last);
      const answer = await request(fetchImpl, new URL(`/v1/events/${id}`, config.baseUrl), Math.ceil(Math.min(config.timeoutMs, left)), {
        headers: { Authorization: `Bearer ${keys.readKey}` },
      });
      if (!('failure' in answer) && answer.status === 200) return field(field(answer.body, 'event'), 'id') === id ? ok : fail('invalid_response');
      // A refused key does not become valid by waiting.
      if (!('failure' in answer) && (answer.status === 401 || answer.status === 403)) return fail(failed(answer));
      // Not stored yet is the expected answer while waiting; anything else is the better explanation if time runs out.
      last = !('failure' in answer) && answer.status === 404 ? 'not_readable_in_time' : failed(answer);
      // Do not start a final request just because the timer rounded down at the deadline.
      if (performance.now() + pollMs >= deadline) return fail(last);
      await sleep(pollMs);
    }
  });
  return [ingest, read];
}

/** Runs every active check once. The worker is asked only of a ready API: its answer would repeat the same outage. */
export async function runChecks(fetchImpl: Fetch, config: Config, pollMs?: number): Promise<CheckResult[]> {
  const canary = config.dryRun ? Promise.resolve([]) : checkCanary(fetchImpl, config, pollMs);
  const readiness = await checkReadiness(fetchImpl, config);
  const worker: CheckResult =
    readiness.outcome === 'ok'
      ? await checkWorker(fetchImpl, config)
      : { check: 'worker', outcome: 'unknown', reason: 'blocked_by_readiness', ms: 0 };
  return [readiness, worker, ...(await canary)];
}
