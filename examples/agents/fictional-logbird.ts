import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fieldMaskKey, maskEvent, normalizeEvent, toEvent } from '@logbird/clickhouse';
import { type AuditEvent, type ReadScope, viewerTokenRequestSchema } from '@logbird/contracts';
import { parseQueryExpression, type QueryExpression } from '@logbird/contracts/query-syntax';
import { readQueryValue } from '@logbird/contracts/record-selector';

const MASK_KEY = fieldMaskKey('fictional');

/**
 * Stands in for a Logbird server on this machine so the example runs without services. Events go through the server's
 * own normalizer, query parser and masks. It holds everything in memory, grants its read key one tenant, and answers
 * only the search terms this example sends.
 */
export async function startFictionalLogbird(grantedTenant: string) {
  const ingestKey = 'lb_ingest_fictional';
  const readKey = 'lb_read_fictional';
  const stored = new Map<string, AuditEvent>();
  const tokens = new Map<string, ReadScope>();
  const requests: { method: string; path: string; bearer: 'ingest key' | 'read key' | 'viewer token' | 'other' }[] = [];

  async function answer(request: IncomingMessage): Promise<[status: number, body: unknown]> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const bearer = request.headers.authorization?.replace(/^Bearer /, '') ?? '';
    const scope = tokens.get(bearer);
    const kind = bearer === ingestKey ? 'ingest key' : bearer === readKey ? 'read key' : scope ? 'viewer token' : 'other';
    requests.push({ method: request.method ?? '', path: url.pathname, bearer: kind });
    const route = `${request.method} ${url.pathname}`;

    if (route === 'POST /v1/events' && kind === 'ingest key') {
      const { events } = JSON.parse(await text(request)) as { events: unknown[] };
      const ids = events.map((event) => {
        const normalized = normalizeEvent(event, { projectId: 'fictional', receivedAt: new Date() });
        if (!normalized.ok) throw new Error(normalized.reason);
        const { event_id: id } = normalized.row;
        if (!stored.has(id)) stored.set(id, toEvent(normalized.row));
        return id;
      });
      return [202, { accepted: ids.length, ids, rejected: [], warnings: [] }];
    }
    if (route === 'POST /v1/viewer-tokens' && kind === 'read key') {
      const { scope: asked, ttlSeconds } = viewerTokenRequestSchema.parse(JSON.parse(await text(request)));
      if (asked.tenantId !== grantedTenant) return [403, { error: { code: 'scope_exceeded', message: 'The key does not grant this scope.' } }];
      const token = `lbv1.${randomUUID()}`;
      tokens.set(token, asked);
      return [201, { token, expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(), scope: asked }];
    }
    if (request.method !== 'GET' || !scope) return [401, { error: { code: 'unauthorized', message: 'No access.' } }];

    const visible = [...stored.values()]
      .filter((event) => inScope(event, scope))
      .map((event) => maskEvent(event, scope.mask, MASK_KEY))
      .sort((a, b) => (a.timestamp + a.id < b.timestamp + b.id ? -1 : 1));
    if (url.pathname === '/v1/project') return [200, { retentionDays: 90, oldestEventAt: visible[0]?.timestamp ?? null }];
    if (url.pathname === '/v1/events') return [200, search(visible, url.searchParams)];
    const event = visible.find(({ id }) => id === decodeURIComponent(url.pathname.slice('/v1/events/'.length)));
    if (!event) return [404, { error: { code: 'not_found', message: 'No such event.' } }];
    const parents: AuditEvent[] = [];
    const parentOf = (child: AuditEvent) => visible.find(({ id }) => id === child.context.parentEventId);
    for (let parent = parentOf(event); parent; parent = parentOf(parent)) parents.unshift(parent);
    const { operationId } = event.context;
    const count = (test: (other: AuditEvent) => boolean) => visible.filter(test).length;
    return [
      200,
      {
        event,
        parents,
        payload: null,
        childCount: count((other) => other.context.parentEventId === event.id),
        operationSize: operationId ? count((other) => other.context.operationId === operationId) : 0,
      },
    ];
  }

  const server = createServer((request, response) => {
    answer(request)
      .catch((error: unknown): [number, unknown] => [422, { error: { code: 'invalid_query', message: String(error) } }])
      .then(([status, body]) => {
        response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    ingestKey,
    readKey,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function text(request: IncomingMessage) {
  let body = '';
  for await (const chunk of request) body += chunk;
  return body;
}

const inScope = (event: AuditEvent, { tenantId, target, actionPrefixes }: ReadScope) =>
  event.tenant?.id === tenantId &&
  (!target || event.targets.some(({ type, id }) => type === target.type && id === target.id)) &&
  (!actionPrefixes || actionPrefixes.some((prefix) => event.action.startsWith(prefix)));

function search(visible: readonly AuditEvent[], params: URLSearchParams) {
  const to = params.get('to') ?? new Date(Date.now() + 60_000).toISOString();
  const from = params.get('from') ?? new Date(Date.parse(to) - 86_400_000).toISOString();
  const matches = compile(params.get('q') ?? '', parseQueryExpression(params.get('q') ?? ''));
  const found = visible.filter((event) => event.timestamp >= from && event.timestamp < to && matches(event));
  if (params.get('order') !== 'asc') found.reverse();
  const start = Number(params.get('cursor') ?? 0);
  const end = start + Number(params.get('limit') ?? 50);
  return {
    data: found.slice(start, end),
    nextCursor: end < found.length ? String(end) : null,
    total: found.length,
    totalExact: true,
    range: { from, to },
    tookMs: 0,
  };
}

const FIELDS: Record<string, (event: AuditEvent, value: string) => boolean> = {
  timestamp: () => true,
  action: (event, value) => event.action === value,
  outcome: (event, value) => event.outcome === value,
  operation: (event, value) => event.context.operationId === value,
};
function compile(q: string, expression: QueryExpression): (event: AuditEvent) => boolean {
  const any = expression.map((terms) =>
    terms.map(({ atom }) => {
      if (atom.kind === 'group') return compile(q, atom.expression);
      const field = atom.kind === 'field' ? FIELDS[atom.field] : undefined;
      if (atom.kind !== 'field' || !field) throw new Error('This stand-in does not implement the search.');
      if (atom.value.kind === 'presence') return () => true;
      if (atom.value.kind !== 'value') throw new Error('This stand-in does not implement the search.');
      const { value } = readQueryValue(q.slice(atom.value.token.start, atom.value.token.end));
      return (event: AuditEvent) => field(event, value);
    }),
  );
  return (event) => any.some((terms) => terms.every((term) => term(event)));
}
