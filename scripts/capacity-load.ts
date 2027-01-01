// The load of scripts/capacity.ts: bounded, paced requests to a Logbird API, and their times. It holds no credentials
// and reads no environment, so the same load runs against a local scratch server and a hosted deployment.
import assert from 'node:assert/strict';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

/** Nothing started from here goes beyond these, whatever the options say. */
export const CAPS = { events: 200_000, seconds: 120, batch: 1000, perSecond: 40, senders: 16, inFlight: 64 } as const;
const REQUEST_TIMEOUT_MS = 30_000;
const STOP_AFTER = { requests: 20, failedShare: 0.05 };

export interface Target {
  /** One per API process. Requests go to them in turn. */
  endpoints: string[];
  ingestKey: string;
  readKey: string;
}
export interface LoadEvent {
  id: string;
  [key: string]: unknown;
}
export type Outcome = 'ok' | 'quota' | 'rate_limited' | 'failed';
export interface Reply {
  outcome: Outcome;
  status: number;
  code: string;
  body: unknown;
}

export function bounded(name: keyof typeof CAPS, value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > CAPS[name]) throw new Error(`${name} must be a whole number from 1 to ${CAPS[name]}.`);
  return value;
}

/** The body of a batch. Made before the load starts: making it in between would delay the timers that measure. */
export const batchBody = (events: LoadEvent[]) => ({ body: JSON.stringify({ events }), ids: events.map((event) => event.id) });
export type Batch = ReturnType<typeof batchBody>;

export function bulkBatches(batch: (size: number) => LoadEvent[], total: number, size: number) {
  const first = batch(Math.min(total, size));
  const sample = first.find((event) => event.tenant && (event.targets as unknown[] | undefined)?.length);
  assert(sample, 'No event with a tenant and a target was generated');
  const history = [batchBody(first)];
  for (let left = total - first.length; left > 0; left -= size) history.push(batchBody(batch(Math.min(left, size))));
  return { history, sample };
}

/** Nearest-rank percentiles. Null without samples: no time was measured. */
export function summarize(milliseconds: readonly number[]) {
  const sorted = milliseconds.toSorted((a, b) => a - b);
  const at = (share: number) => {
    const value = sorted[Math.ceil(sorted.length * share) - 1];
    return value === undefined ? null : Math.round(value * 10) / 10;
  };
  return { samples: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

/** Ends a run that a server cannot carry, instead of adding load to it. A refusal by a limit is an answer, not a failure. */
export function createStop() {
  let requests = 0;
  let failed = 0;
  let reason: string | undefined;
  return {
    record(outcome: Outcome, code: string) {
      requests++;
      if (outcome === 'failed') failed++;
      if (requests >= STOP_AFTER.requests && failed / requests > STOP_AFTER.failedShare)
        reason ??= `${failed} of ${requests} requests failed, the last with ${code}`;
    },
    interrupt() {
      reason = 'Interrupted';
    },
    reason: () => reason,
  };
}
export type Stop = ReturnType<typeof createStop>;

/** Reads the whole body: an answer is complete when its last byte arrived. */
export async function request(url: string, key: string, body?: string): Promise<Reply> {
  try {
    const response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      answer = undefined;
    }
    const code = response.ok ? 'ok' : ((answer as { error?: { code?: string } } | undefined)?.error?.code ?? `http_${response.status}`);
    const outcome = response.ok
      ? 'ok'
      : response.status === 429 && code === 'quota_exceeded'
        ? 'quota'
        : code === 'rate_limited'
          ? 'rate_limited'
          : 'failed';
    return { outcome, status: response.status, code, body: answer };
  } catch (error) {
    return { outcome: 'failed', status: 0, code: error instanceof Error ? error.name : 'error', body: undefined };
  }
}

/** Times and outcomes of one kind of request. */
export function createRecorder(stop: Stop) {
  const times = new Map<Outcome, number[]>();
  const codes: Record<string, number> = {};
  return {
    add(reply: Pick<Reply, 'outcome' | 'code'>, milliseconds: number) {
      const samples = times.get(reply.outcome);
      if (samples) samples.push(milliseconds);
      else times.set(reply.outcome, [milliseconds]);
      if (reply.outcome !== 'ok') codes[reply.code] = (codes[reply.code] ?? 0) + 1;
      stop.record(reply.outcome, reply.code);
    },
    count: (outcome: Outcome) => times.get(outcome)?.length ?? 0,
    report: () => ({
      ...summarize(times.get('ok') ?? []),
      ...(times.has('quota') ? { refusedByQuota: summarize(times.get('quota') ?? []) } : {}),
      notOk: codes,
    }),
  };
}
export type Recorder = ReturnType<typeof createRecorder>;

/** Every excess request must have reached the server and received a quota refusal. */
export function requireRefusals(name: string, report: ReturnType<Recorder['report']>, expected: number, notSent = 0) {
  assert.equal(notSent, 0, `${name}: ${notSent} requests were not sent`);
  assert.deepEqual(report.notOk, { quota_exceeded: expected }, `${name}: expected ${expected} quota refusals`);
  assert.equal(report.refusedByQuota?.samples, expected, `${name}: unexpected quota response status`);
}

/**
 * Starts requests at a fixed rate and times each from the moment it was due. A slow server therefore shows as longer
 * times instead of fewer requests. A request that would exceed the cap of open ones is not sent and is reported.
 */
export async function openLoop(perSecond: number, seconds: number, stop: Stop, work: (index: number, dueAt: number) => Promise<void>) {
  const total = Math.round(perSecond * seconds);
  const startedAt = performance.now();
  const open = new Set<Promise<void>>();
  let notSent = 0;
  for (let index = 0; index < total && !stop.reason(); index++) {
    const dueAt = startedAt + (index * 1000) / perSecond;
    const wait = dueAt - performance.now();
    if (wait > 0) await delay(wait);
    if (stop.reason()) break;
    if (open.size >= CAPS.inFlight) {
      notSent++;
      continue;
    }
    const running: Promise<void> = work(index, dueAt).finally(() => open.delete(running));
    open.add(running);
  }
  await Promise.all(open);
  return { notSent };
}

/** Each sender sends its next batch when the last one was answered. */
export async function closedLoop(senders: number, batches: number, stop: Stop, work: (index: number) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(senders, batches) }, async () => {
      while (next < batches && !stop.reason()) await work(next++);
    }),
  );
}

export function createLoad(target: Target, stop: Stop) {
  let turn = 0;
  const endpoint = () => target.endpoints[turn++ % target.endpoints.length] as string;
  const acknowledged = new Set<string>();

  async function send(batch: Batch, recorder: Recorder, dueAt = performance.now()) {
    const reply = await request(`${endpoint()}/v1/events`, target.ingestKey, batch.body);
    const elapsed = performance.now() - dueAt;
    if (reply.outcome === 'ok') {
      const result = reply.body as { accepted?: number; ids?: unknown; rejected?: unknown } | null;
      const ids = result?.ids;
      if (
        reply.status !== 202 ||
        result?.accepted !== batch.ids.length ||
        (result.rejected !== undefined && (!Array.isArray(result.rejected) || result.rejected.length > 0)) ||
        !Array.isArray(ids) ||
        ids.length !== batch.ids.length ||
        ids.some((id, index) => id !== batch.ids[index])
      ) {
        // A partially rejected batch still acknowledged its accepted events.
        if (reply.status === 202 && Array.isArray(ids)) {
          const submitted = new Set(batch.ids);
          for (const id of ids) if (submitted.has(id)) acknowledged.add(id);
        }
        reply.outcome = 'failed';
        reply.code = 'incomplete_ingest';
      } else {
        for (const id of batch.ids) acknowledged.add(id);
      }
    }
    recorder.add(reply, elapsed);
    return reply;
  }

  async function read(path: string, recorder: Recorder, dueAt = performance.now()) {
    const reply = await request(`${endpoint()}${path}`, target.readKey);
    recorder.add(reply, performance.now() - dueAt);
    return reply;
  }

  /** The reads a customer's history page and an investigation make, in turn. */
  function readCases(window: { from: string; to: string }, sample: LoadEvent) {
    const query = (params: Record<string, string>) => new URLSearchParams({ ...window, ...params }).toString();
    const tenant = (sample.tenant as { id: string }).id;
    const record = (sample.targets as { id: string }[])[0]?.id ?? '';
    return {
      search: `/v1/events?${query({ limit: '50' })}`,
      'tenant history': `/v1/events?${query({ limit: '50', q: `tenant:${JSON.stringify(tenant)}` })}`,
      'record history': `/v1/events?${query({ limit: '50', q: `target:${JSON.stringify(record)}` })}`,
      'one event': `/v1/events/${encodeURIComponent(sample.id)}`,
      facets: `/v1/facets?${query({ field: 'action', limit: '10' })}`,
    };
  }

  /** Paced writes and reads together, for a fixed time. */
  async function steady(options: {
    seconds: number;
    writesPerSecond: number;
    readsPerSecond: number;
    /** One per write. */
    batches: Batch[];
    reads: Record<string, string>;
  }) {
    const writes = createRecorder(stop);
    const cases = Object.entries(options.reads).map(([name, path]) => ({ name, path, recorder: createRecorder(stop) }));
    const before = acknowledged.size;
    const ownDelay = monitorEventLoopDelay({ resolution: 10 });
    ownDelay.enable();
    const startedAt = performance.now();
    const [written, asked] = await Promise.all([
      openLoop(
        options.writesPerSecond,
        options.seconds,
        stop,
        async (index, dueAt) => void (await send(options.batches[index] as Batch, writes, dueAt)),
      ),
      openLoop(options.readsPerSecond, options.seconds, stop, async (index, dueAt) => {
        const { path, recorder } = cases[index % cases.length] as (typeof cases)[number];
        await read(path, recorder, dueAt);
      }),
    ]);
    const seconds = (performance.now() - startedAt) / 1000;
    ownDelay.disable();
    return {
      seconds: Math.round(seconds * 10) / 10,
      eventsPerSecond: Math.round((acknowledged.size - before) / seconds),
      notSent: written.notSent + asked.notSent,
      /** How late this process itself was. Times are only the server's when this is small beside them. */
      senderDelayP99Ms: Math.round(ownDelay.percentile(99) / 1e5) / 10,
      writes: writes.report(),
      reads: Object.fromEntries(cases.map(({ name, recorder }) => [name, recorder.report()])),
    };
  }

  return { acknowledged, send, read, readCases, steady };
}
