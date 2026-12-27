import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';

/** Upper bounds in seconds. 2 is the threshold proposed in docs/alerts-status.md. */
const BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30];
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const escaped = (value: string) => value.replace(/[\\"\n]/g, (char) => (char === '\n' ? '\\n' : `\\${char}`));

/**
 * Request counts and durations of this process, in the Prometheus text format. Every label comes from a fixed set: the
 * route as it is written in the code, a known method, and the status. Nothing else of a request is read, so no path, id,
 * query, key or address can appear.
 */
export function createHttpMetrics(now: () => number = () => performance.now()) {
  const requests = new Map<string, number>();
  const durations = new Map<string, { buckets: number[]; sum: number; count: number }>();

  const measure: MiddlewareHandler = async (c, next) => {
    const start = now();
    await next();
    const seconds = (now() - start) / 1000;
    // Middleware is registered for ALL methods, and its pattern can match a path that no handler answers.
    const route = matchedRoutes(c).findLast((matched) => matched.method !== 'ALL')?.path ?? 'unmatched';
    const labels = `method="${METHODS.has(c.req.method) ? c.req.method : 'OTHER'}",route="${escaped(route)}"`;
    const counted = `${labels},status="${c.res.status}"`;
    requests.set(counted, (requests.get(counted) ?? 0) + 1);
    const duration = durations.get(labels) ?? { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 };
    durations.set(labels, duration);
    BUCKETS.forEach((bound, index) => {
      if (seconds <= bound) duration.buckets[index] = (duration.buckets[index] ?? 0) + 1;
    });
    duration.sum += seconds;
    duration.count++;
  };

  const text = () =>
    [
      '# HELP logbird_http_requests_total Requests this API process answered.',
      '# TYPE logbird_http_requests_total counter',
      ...[...requests].map(([labels, count]) => `logbird_http_requests_total{${labels}} ${count}`),
      '# HELP logbird_http_request_duration_seconds Time until the response was ready, without sending a streamed body.',
      '# TYPE logbird_http_request_duration_seconds histogram',
      ...[...durations].flatMap(([labels, { buckets, sum, count }]) => [
        ...buckets.map((value, index) => `logbird_http_request_duration_seconds_bucket{${labels},le="${BUCKETS[index]}"} ${value}`),
        `logbird_http_request_duration_seconds_bucket{${labels},le="+Inf"} ${count}`,
        `logbird_http_request_duration_seconds_sum{${labels}} ${sum}`,
        `logbird_http_request_duration_seconds_count{${labels}} ${count}`,
      ]),
      '',
    ].join('\n');

  return { measure, text };
}

/**
 * Serves the metrics on a port of their own. The API has no route for them, so no proxy, key or session reaches them.
 * A port that cannot be opened is logged and does not stop the API: the missing scrape shows it.
 */
export function serveMetrics(text: () => string, { port, hostname }: { port: number; hostname: string }): Server {
  const server = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/metrics') return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' }).end(text());
  });
  server.on('error', (error: NodeJS.ErrnoException) =>
    console.error(JSON.stringify({ level: 'error', event: 'metrics.listen_error', port, hostname, code: error.code })),
  );
  return server.listen(port, hostname, () =>
    console.log(JSON.stringify({ level: 'info', event: 'metrics.ready', hostname, port: (server.address() as AddressInfo).port })),
  );
}
