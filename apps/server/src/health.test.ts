import { checkWorkerProgress } from '@logbird/worker/progress-check';
import { connection } from '@logbird/worker/queue';
import { afterEach, expect, it, vi } from 'vitest';
import { app } from './app';
import { READINESS_TIMEOUT_MS } from './readiness';

vi.mock('@logbird/worker/progress-check', () => ({ checkWorkerProgress: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
});

it('reports every dependency by name when all answer', async () => {
  const ready = await app.request('/readyz');
  expect(ready.status).toBe(200);
  expect(await ready.json()).toMatchObject({ status: 'ok', checks: { postgres: true, clickhouse: true, redis: true } });
  const health = await app.request('/health');
  expect(health.status).toBe(200);
  expect(await health.json()).toEqual({ status: 'ok', postgres: true, clickhouse: true, redis: true });
});

it('answers 503 degraded naming Redis within the timeout when Redis never answers, sharing one PING (#171)', async () => {
  // What an unreachable Redis does to a client that queues commands: the PING is never answered.
  let release: (error: Error) => void = () => undefined;
  const ping = vi.spyOn(connection, 'ping').mockImplementation(
    () =>
      new Promise<'PONG'>((_, reject) => {
        release = reject;
      }),
  );
  const started = Date.now();
  const [ready, again, health] = await Promise.all([app.request('/readyz'), app.request('/readyz'), app.request('/health')]);
  expect(Date.now() - started).toBeLessThan(READINESS_TIMEOUT_MS + 1500);
  for (const response of [ready, again]) {
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({ status: 'degraded', checks: { postgres: true, clickhouse: true, redis: false } });
    // The non-failing details are still reported.
    expect(body.audit).toBeDefined();
    expect(body.maintenance.failedIngestRepairs).toBeDefined();
  }
  expect(health.status).toBe(503);
  expect(await health.json()).toEqual({ status: 'degraded', postgres: true, clickhouse: true, redis: false });
  expect(ping).toHaveBeenCalledTimes(1);

  // The queued PING fails or is answered when the connection settles: the next probe is a fresh one.
  release(new Error('Connection is closed.'));
  ping.mockRestore();
  await new Promise((resolve) => setImmediate(resolve));
  const recovered = await app.request('/readyz');
  expect(recovered.status).toBe(200);
  expect((await recovered.json()).checks.redis).toBe(true);
});

it('fails at once, without sending a PING, while the Redis client is disconnected', async () => {
  const ping = vi.spyOn(connection, 'ping');
  const status = vi.spyOn(connection, 'status', 'get').mockReturnValue('reconnecting');
  const started = Date.now();
  const ready = await app.request('/readyz');
  expect(Date.now() - started).toBeLessThan(READINESS_TIMEOUT_MS);
  expect(ready.status).toBe(503);
  expect((await ready.json()).checks).toEqual({ postgres: true, clickhouse: true, redis: false });
  expect(ping).not.toHaveBeenCalled();
  status.mockRestore();
  expect((await app.request('/readyz')).status).toBe(200);
});

it('fails only for a monitor that asks about the worker, and tells it nothing but the status (#55)', async () => {
  const progress = vi.mocked(checkWorkerProgress);
  const report = (status: string) => ({ status, retention: { longestOverdue: [{ projectId: 'secret-project' }] } }) as never;
  progress.mockResolvedValue(report('late'));
  const routing = await app.request('/readyz');
  expect(routing.status).toBe(200);
  expect(await routing.json()).not.toHaveProperty('worker');
  expect(progress).not.toHaveBeenCalled();

  const monitor = await app.request('/readyz?require=worker');
  expect(monitor.status).toBe(503);
  const body = await monitor.text();
  expect(JSON.parse(body)).toMatchObject({ status: 'degraded', worker: 'late', checks: { postgres: true } });
  expect(body).not.toContain('secret-project');

  progress.mockRejectedValue(new Error('QA outage'));
  expect(await (await app.request('/readyz?require=worker')).json()).toMatchObject({ worker: 'unknown', status: 'degraded' });
  progress.mockResolvedValue(report('ok'));
  expect((await app.request('/readyz?require=worker')).status).toBe(200);
});
