import { normalizeEvent, toEvent } from '@logbird/clickhouse';
import type { EventInput } from '@logbird/sdk';
import type { AuditEvent } from '@logbird/sdk/read';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { expect, it, vi } from 'vitest';
import manifest from '../package.json' with { type: 'json' };
import { createMcpServer, type InvestigatorOptions } from './index';
import { LIMITS } from './investigator';

const KEY = 'lb_read_fictional';
const SCOPE: InvestigatorOptions['scope'] = { tenantId: 'hotel-palm', mask: ['ip', 'user_agent', 'actor_email'] };

function stored(event: Partial<EventInput> & { id: string }): AuditEvent {
  const input = { action: 'rate.updated', tenant: { id: 'hotel-palm' }, occurredAt: '2026-12-01T10:00:00.000Z', ...event };
  const normalized = normalizeEvent(input, { projectId: 'fictional', receivedAt: new Date('2026-12-01T10:00:01.000Z') });
  if (!normalized.ok) throw new Error(normalized.reason);
  return toEvent(normalized.row) as AuditEvent;
}

type Answer = { status?: number; body: unknown };
interface Stub {
  token?: (body: { scope: unknown }, count: number) => Answer;
  page?: (url: URL) => Answer;
  detail?: () => Answer;
  events?: AuditEvent[];
}
async function connect(stub: Stub = {}, options: Partial<InvestigatorOptions> = {}) {
  const requests: { path: string; q: string | null; bearer: string | null; method: string }[] = [];
  let minted = 0;
  const events = stub.events ?? [stored({ id: 'evt-1' })];
  const send = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    requests.push({ path: url.pathname, q: url.searchParams.get('q'), bearer: new Headers(init.headers).get('authorization'), method });
    const respond = ({ status = 200, body }: Answer) => Response.json(body, { status });
    if (url.pathname === '/v1/viewer-tokens') {
      const body = JSON.parse(String(init.body)) as { scope: unknown };
      minted += 1;
      return respond(
        stub.token?.(body, minted) ?? {
          status: 201,
          body: { token: `lbv1.${minted}`, expiresAt: new Date(Date.now() + 900_000).toISOString(), scope: body.scope },
        },
      );
    }
    if (url.pathname === '/v1/project') return respond({ body: { retentionDays: 90, oldestEventAt: '2026-11-01T00:00:00.000Z' } });
    if (url.pathname === '/v1/events')
      return respond(stub.page?.(url) ?? { body: { data: events, nextCursor: null, total: events.length, totalExact: true, tookMs: 1 } });
    return respond(stub.detail?.() ?? { body: { event: events[0], parents: [], payload: null, childCount: 0, operationSize: 0 } });
  });
  const server = createMcpServer({ endpoint: 'https://audit.example.test', readKey: KEY, scope: SCOPE, fetch: send as typeof fetch, ...options });
  const client = new Client({ name: 'test', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]?.text ?? '';
    return { error: result.isError === true, text, json: result.isError ? undefined : JSON.parse(text) };
  };
  return { client, call, requests };
}
const codes = (json: { uncertainty: { code: string }[] }) => json.uncertainty.map((item) => item.code);

it('offers only read-only tools and reports the package version', async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name).sort()).toEqual(['get_event', 'history_coverage', 'investigate_operation', 'search_events']);
  for (const tool of tools) {
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tool.inputSchema).toMatchObject({ additionalProperties: false });
  }
  expect(client.getServerVersion()?.version).toBe(manifest.version);
});

it('uses the key only to mint a token for exactly the configured scope', async () => {
  const token = vi.fn(() => undefined as never);
  const { call, requests } = await connect({ token });
  await Promise.all([call('search_events'), call('history_coverage')]);
  expect(token).toHaveBeenCalledExactlyOnceWith({ scope: SCOPE, ttlSeconds: 900 }, 1);
  expect(requests.filter((request) => request.bearer === `Bearer ${KEY}`).map((request) => request.path)).toEqual(['/v1/viewer-tokens']);
  expect(requests.filter((request) => request.method !== 'GET')).toHaveLength(1);
});

it.each<[string, Answer]>([
  ['scope_refused', { status: 403, body: { error: { code: 'scope_exceeded', message: 'server text' } } }],
  ['key_refused', { status: 401, body: {} }],
  ['token_failed', { status: 500, body: {} }],
  [
    'token_invalid',
    { status: 201, body: { token: 'lbv1.x', expiresAt: new Date(Date.now() + 900_000).toISOString(), scope: { tenantId: 'hotel-palm' } } },
  ],
])('reads nothing after %s', async (code, answer) => {
  const { call, requests } = await connect({ token: () => answer });
  const result = await call('search_events');
  expect(result.error).toBe(true);
  expect(JSON.parse(result.text).error.code).toBe(code);
  expect(result.text).not.toMatch(/server text|lb_read|audit\.example/);
  expect(requests.map((request) => request.path)).toEqual(['/v1/viewer-tokens']);
});

it('mints once more when a token is refused, then gives up', async () => {
  let refused = 1;
  const recovering = await connect({ page: () => (refused-- > 0 ? { status: 401, body: {} } : (undefined as never)) });
  expect((await recovering.call('search_events')).error).toBe(false);
  const failing = await connect({ page: () => ({ status: 401, body: {} }) });
  expect((await failing.call('search_events')).error).toBe(true);
  expect(failing.requests.filter((request) => request.path === '/v1/viewer-tokens')).toHaveLength(2);
});

it.each<[string, Partial<EventInput>]>([
  ['another tenant', { tenant: { id: 'hotel-sea' } }],
  ['no tenant', { tenant: undefined }],
  ['an unmasked address', { context: { ip: '203.0.113.7' } }],
  ['an unmasked browser', { context: { userAgent: 'Mozilla/5.0' } }],
  ['an unmasked email', { actor: { type: 'user', id: 'u1', email: 'maya@example.test' } }],
])('discards an answer that holds an event with %s', async (_, change) => {
  const bad = stored({ id: 'evt-bad', ...change });
  const { call } = await connect({ events: [bad] });
  for (const [name, args] of [
    ['search_events', {}],
    ['get_event', { id: 'evt-bad' }],
    ['investigate_operation', { operationId: 'op' }],
  ] as const) {
    const result = await call(name, args);
    expect(JSON.parse(result.text)).toMatchObject({ error: { code: 'scope_violation' } });
    expect(result.text).not.toContain('evt-bad');
  }
});

it('checks the record and action limits of the scope as well', async () => {
  const scope = { ...SCOPE, target: { type: 'room', id: '101' }, actionPrefixes: ['rate.'] };
  const events = (change: Partial<EventInput>) => [stored({ id: 'e', targets: [{ type: 'room', id: '101' }], ...change })];
  expect((await (await connect({ events: events({}) }, { scope })).call('search_events')).error).toBe(false);
  for (const change of [{ targets: [{ type: 'room', id: '102' }] }, { action: 'booking.created' }])
    expect((await (await connect({ events: events(change) }, { scope })).call('search_events')).error).toBe(true);
});

it('keeps a filter inside its own term', async () => {
  const { call, requests } = await connect();
  await call('investigate_operation', { operationId: 'op") OR tenant:(*' });
  await call('investigate_operation', { operationId: 'op*' });
  await call('search_events', { q: 'action:a OR action:b', operationId: 'op-1' });
  const queries = requests.filter((request) => request.path === '/v1/events').map((request) => request.q);
  expect(queries).toEqual(['operation:"op\\") OR tenant:(\\*"', 'operation:"op\\*"', '((action:a OR action:b) AND operation:"op-1")']);
  const before = requests.length;
  expect((await call('search_events', { q: 'action:a) OR (action:b' })).error).toBe(true);
  expect(requests).toHaveLength(before);
});

it.each<[string, Record<string, unknown>]>([
  ['search_events', { limit: 1000 }],
  ['search_events', { tenantId: 'hotel-sea' }],
  ['search_events', { from: 'yesterday' }],
  ['search_events', { to: '2026-12-01T00:00:00Z' }],
  ['get_event', {}],
])('refuses a call of %s with %j before reading', async (name, args) => {
  const { call, requests } = await connect();
  const result = await call(name, args).catch(() => ({ error: true }));
  expect(result.error).toBe(true);
  expect(requests).toEqual([]);
});

it('cites events without change values, metadata or payloads unless values are allowed', async () => {
  const event = stored({
    id: 'evt-1',
    targets: [{ type: 'room', id: '101' }],
    changes: [{ field: 'price', before: 'BEFORE-VALUE', after: 'AFTER-VALUE' }],
    metadata: { note: 'METADATA-VALUE' },
    context: { traceId: '0af7651916cd43dd8448eb211c80319c' },
  });
  const plain = await (await connect({ events: [event] })).call('search_events');
  expect(plain.json.events[0]).toMatchObject({ eventId: 'evt-1', changes: [{ field: 'price' }], links: [] });
  expect(plain.text).not.toMatch(/-VALUE/);
  const open = await (await connect({ events: [event] }, { changeValues: true, links: [{ type: 'datadog' }] })).call('search_events');
  expect(open.json.events[0]).toMatchObject({
    changes: [{ field: 'price', before: 'BEFORE-VALUE', after: 'AFTER-VALUE' }],
    links: [{ kind: 'trace', destination: 'Datadog' }],
  });
  expect(open.text).not.toContain('METADATA-VALUE');
});

it('says what an answer does not establish', async () => {
  const empty = await connect({ events: [] });
  expect(codes((await empty.call('search_events')).json)).toEqual(expect.arrayContaining(['producer_reported', 'window_defaulted', 'nothing_found']));
  expect(codes((await empty.call('investigate_operation', { operationId: 'op' })).json)).toEqual(
    expect.arrayContaining(['nothing_found', 'not_a_snapshot']),
  );
  expect(codes((await empty.call('history_coverage')).json)).toContain('history_bounded');
  const missing = await connect({ detail: () => ({ status: 404, body: { error: { code: 'not_found', message: 'x' } } }) });
  expect((await missing.call('get_event', { id: 'gone' })).json).toMatchObject({ event: null, uncertainty: [{ code: 'not_found' }] });
  const narrow = await connect({}, { scope: { ...SCOPE, actionPrefixes: ['rate.'] } });
  expect(codes((await narrow.call('investigate_operation', { operationId: 'op' })).json)).toContain('scope_partial');
});

it('stops at its event limit and says the operation was cut', async () => {
  let page = 0;
  const { call } = await connect({
    page: () => {
      page += 1;
      const data = Array.from({ length: 100 }, (_, index) => stored({ id: `evt-${page}-${index}` }));
      return { body: { data, nextCursor: `c${page}`, total: 5000, totalExact: false, tookMs: 1 } };
    },
  });
  const { json } = await call('investigate_operation', { operationId: 'op' });
  expect(page).toBe(LIMITS.operationEvents / 100);
  expect(json.complete).toBe(false);
  expect(codes(json)).toContain('operation_cut');
});

it('bounds a long answer and says how many events it left out', async () => {
  const targets = Array.from({ length: 60 }, (_, index) => ({ type: 'room', id: `${index}-${'x'.repeat(200)}` }));
  const events = Array.from({ length: 50 }, (_, index) => stored({ id: `evt-${index}`, targets, description: 'd'.repeat(500) }));
  const { json, text } = await (await connect({ events })).call('search_events', { limit: 50 });
  expect(text.length).toBeLessThanOrEqual(LIMITS.answer);
  expect(json.events.length).toBeLessThan(50);
  expect(json.events[0]).toMatchObject({ cut: ['records'] });
  expect(json.events[0].records).toHaveLength(LIMITS.listItems);
  expect(json.nextCursor).toBeNull();
  expect(codes(json)).toContain('answer_cut');
});

it('never shows what the server said when a read fails', async () => {
  const body = { error: { code: 'invalid_query', message: 'server text about lb_read_fictional' } };
  for (const [status, code] of [
    [422, 'query_refused'],
    [429, 'rate_limited'],
    [500, undefined],
  ] as const) {
    const { call } = await connect({ page: () => ({ status, body }) });
    const result = await call('search_events');
    expect(result.error).toBe(true);
    if (code) expect(result.text).toContain(code);
    expect(result.text).not.toMatch(/server text|lb_read|audit\.example/);
  }
});
