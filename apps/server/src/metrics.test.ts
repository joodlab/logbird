import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { createHttpMetrics, serveMetrics } from './metrics';

// No service needs to run, as in openapi-servers.test.ts: every request here is answered before one is used.
process.env.APP_URL ??= 'https://audit.example.invalid';
process.env.DATABASE_URL ??= 'postgresql://ci:ci@127.0.0.1:1/logbird_ci';
process.env.REDIS_URL ??= 'redis://127.0.0.1:1';
process.env.BETTER_AUTH_SECRET ??= 'metrics-test-placeholder-secret-value';
process.env.CLICKHOUSE_URL ??= 'http://127.0.0.1:1';
process.env.CLICKHOUSE_DATABASE ??= 'logbird';
process.env.CLICKHOUSE_USER ??= 'default';
process.env.CLICKHOUSE_PASSWORD ??= 'ci';
delete process.env.METRICS_PORT;

const { app, httpMetrics } = await import('./app');
const { rateLimitStore } = await import('./rate-limit');

afterAll(async () => {
  const [{ prisma }, { clickhouse }, { closeRetentionQueue }] = await Promise.all([
    import('@logbird/database'),
    import('./clickhouse'),
    import('../../worker/src/queue'),
  ]);
  await Promise.allSettled([rateLimitStore.quit(), closeRetentionQueue(), clickhouse.close(), prisma.$disconnect()]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const CUSTOMER = 'fictional-guest@example.com';
/** The routes of the API behind the metrics, as app.ts adds them when METRICS_PORT is set. */
function measured() {
  const metrics = createHttpMetrics();
  return { metrics, api: new Hono().use('*', metrics.measure).route('/', app) };
}
const series = (text: string) => text.split('\n').filter((line) => line && !line.startsWith('#'));

it('collects nothing by default, and the API never has a route for it', async () => {
  expect(httpMetrics).toBeUndefined();
  for (const path of ['/metrics', '/internal/metrics', '/v1/metrics']) expect((await app.request(path)).status, path).toBe(404);
  const { paths } = (await (await app.request('/openapi.json')).json()) as { paths: object };
  expect(Object.keys(paths).filter((path) => path.includes('metrics'))).toEqual([]);
  const { metrics, api } = measured();
  expect((await api.request('/metrics')).status).toBe(404);
  expect(series(metrics.text())[0]).toBe('logbird_http_requests_total{method="GET",route="unmatched",status="404"} 1');
});

it('labels requests with the route of the code and nothing of the request', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  // The limiter lets requests pass without Redis. Fail at once instead of waiting for a connection.
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(rateLimitStore, 'sendCommand').mockRejectedValue(new Error('No Redis in this test.'));
  const { metrics, api } = measured();
  const secret = 'lb_read_fictional_secret';
  const headers = { authorization: `Bearer ${secret}`, 'user-agent': CUSTOMER, 'x-request-id': 'req_fictional' };
  for (const id of ['evt_1', 'evt_2', encodeURIComponent(CUSTOMER)])
    await api.request(`/v1/events/${id}?q=${encodeURIComponent(CUSTOMER)}`, { headers });
  await api.request(`/api/projects/prj_fictional/events?token=${secret}`, { headers });
  await api.request(`/nothing/${CUSTOMER}`, { headers });
  await api.request('/v1/events/evt_1', { method: 'BREW', headers });

  const text = metrics.text();
  expect(text).toMatch(/requests_total\{method="GET",route="\/v1\/events\/:[a-zA-Z]+",status="401"\} 3\n/);
  expect(text).toContain('logbird_http_requests_total{method="GET",route="/api/projects/:projectId/events",status="401"} 1\n');
  expect(text).toContain('logbird_http_requests_total{method="GET",route="unmatched",status="404"} 1\n');
  expect(text).toContain('logbird_http_requests_total{method="OTHER",route="unmatched",status="404"} 1\n');
  for (const value of ['evt_', 'fictional', 'example.com', 'q=', 'token', 'Bearer', 'req_']) expect(text, value).not.toContain(value);
  for (const line of series(text))
    expect(
      [...line.matchAll(/([a-z]+)="/g)].map((match) => match[1]).filter((name) => !['method', 'route', 'status', 'le'].includes(name as string)),
    ).toEqual([]);
});

it('counts an error of a handler and an answer of a middleware with their status', async () => {
  const metrics = createHttpMetrics();
  const api = new Hono()
    .use('*', metrics.measure)
    .use('/limited', async (c) => c.body(null, 429))
    .get('/limited', (c) => c.text('ok'))
    .get('/broken', () => {
      throw new Error(CUSTOMER);
    })
    .onError((_error, c) => c.body(null, 500));
  await api.request('/limited');
  await api.request('/broken');
  expect(series(metrics.text()).slice(0, 2)).toEqual([
    'logbird_http_requests_total{method="GET",route="/limited",status="429"} 1',
    'logbird_http_requests_total{method="GET",route="/broken",status="500"} 1',
  ]);
});

it('reports durations in seconds, in cumulative buckets', async () => {
  const times = [1000, 1250, 5000, 8000];
  const metrics = createHttpMetrics(() => times.shift() as number);
  const api = new Hono().use('*', metrics.measure).get('/', (c) => c.text('ok'));
  await api.request('/'); // 250 ms
  await api.request('/'); // 3000 ms
  const text = metrics.text();
  const bucket = (le: string) => text.match(new RegExp(`_bucket\\{method="GET",route="/",le="${le.replace('+', '\\+')}"\\} (\\d+)`))?.[1];
  expect(['0.1', '0.25', '2', '5', '+Inf'].map(bucket)).toEqual(['0', '1', '1', '2', '2']);
  expect(text).toContain('logbird_http_request_duration_seconds_sum{method="GET",route="/"} 3.25\n');
  expect(text).toContain('logbird_http_request_duration_seconds_count{method="GET",route="/"} 2\n');
});

it('answers a scrape on its own port, and a stopped one is a failed scrape rather than zero requests', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const metrics = createHttpMetrics();
  const server = serveMetrics(metrics.text, { port: 0, hostname: '127.0.0.1' });
  await once(server, 'listening');
  const { address, port } = server.address() as AddressInfo;
  expect(address).toBe('127.0.0.1');
  const url = `http://127.0.0.1:${port}`;
  const scrape = await fetch(`${url}/metrics`);
  expect([scrape.status, scrape.headers.get('content-type')]).toEqual([200, 'text/plain; version=0.0.4; charset=utf-8']);
  // Before the first request there is no series at all, which is not the same as a count of 0.
  expect(series(await scrape.text())).toEqual([]);
  expect((await fetch(`${url}/`)).status).toBe(404);
  expect((await fetch(`${url}/metrics`, { method: 'POST' })).status).toBe(404);

  const second = serveMetrics(metrics.text, { port, hostname: '127.0.0.1' });
  await once(second, 'error');
  expect(error).toHaveBeenCalledWith(expect.stringMatching(/"event":"metrics.listen_error".*"code":"EADDRINUSE"/));
  second.close();

  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await expect(fetch(`${url}/metrics`)).rejects.toThrow('fetch failed');
});
