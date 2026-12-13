import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { boundedProbe, isUp, READINESS_STALE_MS, READINESS_TIMEOUT_MS, ReadinessTimeoutError, redisPing } from './readiness';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
const never = () => new Promise<never>(() => undefined);
/** Settles `promise` into a value the test can inspect without an unhandled rejection while timers advance. */
const outcome = <T>(promise: Promise<T>) =>
  promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );

it('passes a prompt answer or failure through unchanged and leaves no timer behind', async () => {
  await expect(boundedProbe(() => 'PONG')()).resolves.toBe('PONG');
  await expect(boundedProbe(async () => 7)()).resolves.toBe(7);
  await expect(boundedProbe(() => Promise.reject(new Error('refused')))()).rejects.toThrow('refused');
  // A probe that throws before returning a promise is a failure too, not a crash of the caller.
  await expect(
    boundedProbe(() => {
      throw new Error('not connected');
    })(),
  ).rejects.toThrow('not connected');
  expect(vi.getTimerCount()).toBe(0);
});

it('answers within the timeout when the dependency never does (#171)', async () => {
  const run = vi.fn(never);
  const probe = boundedProbe(run);
  const pending = outcome(probe());
  await vi.advanceTimersByTimeAsync(READINESS_TIMEOUT_MS - 1);
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toEqual({ error: expect.any(ReadinessTimeoutError) });
  expect(await isUp(boundedProbe(() => 'PONG'))).toBe(true);
  const down = isUp(probe);
  await vi.advanceTimersByTimeAsync(READINESS_TIMEOUT_MS);
  expect(await down).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('shares one pending probe between health requests instead of queueing one per request', async () => {
  const run = vi.fn(never);
  const probe = boundedProbe(run);
  const first = [outcome(probe()), outcome(probe()), outcome(probe())];
  await vi.advanceTimersByTimeAsync(READINESS_TIMEOUT_MS);
  // Later requests, each with its own full timeout, still join the same unanswered probe.
  const later = outcome(probe());
  await vi.advanceTimersByTimeAsync(READINESS_TIMEOUT_MS - 1);
  let settled = false;
  void later.then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  for (const result of [...first, later]) expect(await result).toEqual({ error: expect.any(ReadinessTimeoutError) });
  expect(run).toHaveBeenCalledTimes(1);
});

it('delivers a late answer to every request still waiting, then probes afresh', async () => {
  let answer: (value: string) => void = () => undefined;
  const run = vi.fn(() => new Promise<string>((resolve) => (answer = resolve)));
  const probe = boundedProbe(run);
  const early = outcome(probe());
  await vi.advanceTimersByTimeAsync(READINESS_TIMEOUT_MS);
  expect(await early).toEqual({ error: expect.any(ReadinessTimeoutError) });
  const waiting = probe();
  answer('PONG');
  await expect(waiting).resolves.toBe('PONG');
  run.mockImplementationOnce(async () => 'PONG again');
  await expect(probe()).resolves.toBe('PONG again');
  expect(run).toHaveBeenCalledTimes(2);
});

it('starts a new probe after a failure, so recovery shows on the next request', async () => {
  const run = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce('PONG');
  const probe = boundedProbe(run);
  expect(await isUp(probe)).toBe(false);
  expect(await isUp(probe)).toBe(true);
});

it('abandons a probe that never answers once it is stale, so a lost reply cannot report down forever', async () => {
  const run = vi.fn<() => Promise<string>>().mockImplementationOnce(never).mockResolvedValue('PONG');
  const probe = boundedProbe(run);
  const lost = outcome(probe());
  await vi.advanceTimersByTimeAsync(READINESS_STALE_MS - 1);
  expect(await lost).toEqual({ error: expect.any(ReadinessTimeoutError) });
  const stillShared = outcome(probe());
  await vi.advanceTimersByTimeAsync(1);
  await expect(probe()).resolves.toBe('PONG');
  expect(run).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(READINESS_TIMEOUT_MS);
  expect(await stillShared).toEqual({ error: expect.any(ReadinessTimeoutError) });
  // The abandoned probe settling late must not clear or disturb its replacement.
  await expect(probe()).resolves.toBe('PONG');
});

it('honours a custom timeout', async () => {
  const pending = outcome(boundedProbe(never, { timeoutMs: 50 })());
  await vi.advanceTimersByTimeAsync(50);
  expect(await pending).toEqual({ error: expect.objectContaining({ message: 'No answer within 50 ms' }) });
});

it.each(['reconnecting', 'close', 'end'])('fails a Redis PING at once while the client is %s, queueing nothing', (status) => {
  const ping = vi.fn(async () => 'PONG');
  expect(() => redisPing({ status, ping })).toThrow('Redis is not connected');
  expect(ping).not.toHaveBeenCalled();
});

it.each(['ready', 'connect', 'connecting', 'wait'])('sends the Redis PING while the client is %s', async (status) => {
  const ping = vi.fn(async () => 'PONG');
  await expect(redisPing({ status, ping })).resolves.toBe('PONG');
  expect(ping).toHaveBeenCalledTimes(1);
});
