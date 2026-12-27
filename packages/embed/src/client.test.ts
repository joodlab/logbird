import {
  eventDetailSchema,
  type ReadScope as ContractScope,
  readScopeSchema,
  searchResponseSchema,
  type ViewerTokenResponse,
} from '@logbird/contracts';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createViewerClient, type ReadScope, ViewerError, type ViewerToken } from './client';
import { auditEvent, page, viewerToken } from './fixture';
import { createViewerToken } from './server';
import { isDetail, isPage } from './validate';

const endpoint = 'https://audit.example.invalid/';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const code = (promise: Promise<unknown>) =>
  promise.then(
    () => 'resolved',
    (error: unknown) => (error instanceof ViewerError ? error.code : String(error)),
  );
afterEach(() => vi.useRealTimers());

describe('contracts', () => {
  it('uses the scope and token shapes of packages/contracts', () => {
    expectTypeOf<ReadScope>().toEqualTypeOf<ContractScope>();
    expectTypeOf<ViewerToken>().toEqualTypeOf<ViewerTokenResponse>();
    expect(readScopeSchema.parse({ tenantId: 'biz_1', mask: ['ip', 'user_agent', 'actor_email'] } satisfies ReadScope)).toBeTruthy();
  });
  it('accepts what the schemas accept and refuses damaged answers', () => {
    const answer = page(['a']);
    expect(isPage(searchResponseSchema.parse(answer))).toBe(true);
    const detail = { event: auditEvent('a'), payload: null, parents: [], childCount: 0, operationSize: 0 };
    expect(isDetail(eventDetailSchema.parse(detail))).toBe(true);
    for (const damaged of [
      null,
      {},
      { ...answer, nextCursor: '' },
      { ...answer, total: -1 },
      { ...answer, data: [{ ...auditEvent('a'), changes: [{}] }] },
    ])
      expect(isPage(damaged)).toBe(false);
  });
});

describe('viewer client', () => {
  it('sends only the viewer token, in a header, without cookies', async () => {
    const send = vi.fn<typeof fetch>(async () => json(page(['a'])));
    const client = createViewerClient({ endpoint, getToken: async () => viewerToken(), fetch: send });
    expect((await client.search({ q: 'actor:"x"', limit: 5 })).data).toHaveLength(1);
    const [url, init] = send.mock.calls[0] ?? [];
    expect(url).toBe('https://audit.example.invalid/v1/events?q=actor%3A%22x%22&limit=5');
    expect(init).toMatchObject({ headers: { Authorization: 'Bearer lbv1.a.mac' }, credentials: 'omit', cache: 'no-store', redirect: 'error' });
    expect(client.scope()).toEqual({ tenantId: 'biz_1' });
  });

  it('refuses a read key and never sends it', async () => {
    const send = vi.fn<typeof fetch>();
    const secret = 'lb_read_0123456789';
    const client = createViewerClient({ endpoint, getToken: async () => ({ ...viewerToken(), token: secret }), fetch: send });
    const error = await client.horizon().catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: 'token_invalid' });
    expect(String(error)).not.toContain(secret);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses an endpoint without https', () => {
    expect(() => createViewerClient({ endpoint: 'http://audit.example.invalid', getToken: async () => viewerToken() })).toThrow(TypeError);
    expect(() => createViewerClient({ endpoint: 'http://localhost:4601', getToken: async () => viewerToken() })).not.toThrow();
  });

  it('asks for one token for reads at the same time and renews it before it runs out', async () => {
    vi.useFakeTimers();
    const getToken = vi.fn(async () => viewerToken({ tenantId: 'biz_1' }, 'a', 60_000));
    const client = createViewerClient({ endpoint, getToken, fetch: async () => json(page([])) });
    await Promise.all([client.search({}), client.search({})]);
    expect(getToken).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(31_000);
    await client.search({});
    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it('keeps using a token that a wrong device clock calls expired', async () => {
    const getToken = vi.fn(async () => viewerToken({ tenantId: 'biz_1' }, 'a', -3_600_000));
    const client = createViewerClient({ endpoint, getToken, fetch: async () => json(page([])) });
    await client.search({});
    await client.search({});
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  it('renews a refused token once, then reports it', async () => {
    let issued = 0;
    const getToken = vi.fn(async () => viewerToken({ tenantId: 'biz_1' }, `t${++issued}`));
    const send = vi.fn<typeof fetch>(async (_url, init) =>
      new Headers(init?.headers).get('authorization') === 'Bearer lbv1.t1.mac' ? json({}, 401) : json(page(['a'])),
    );
    expect((await createViewerClient({ endpoint, getToken, fetch: send }).search({})).data).toHaveLength(1);
    expect(getToken).toHaveBeenCalledTimes(2);
    const refused = vi.fn<typeof fetch>(async () => json({}, 401));
    expect(await code(createViewerClient({ endpoint, getToken, fetch: refused }).search({}))).toBe('unauthorized');
    expect(refused).toHaveBeenCalledTimes(2);
  });

  it('refuses a renewed token with another scope, whatever its order', async () => {
    const scopes: ReadScope[] = [
      { tenantId: 'biz_1', mask: ['ip', 'user_agent'] },
      { mask: ['user_agent', 'ip'], tenantId: 'biz_1' },
      { tenantId: 'biz_1', mask: ['ip'] },
    ];
    const client = createViewerClient({
      endpoint,
      getToken: async () => viewerToken(scopes.shift(), 'a'),
      fetch: async () => (scopes.length === 1 ? json(page([])) : json({}, 401)),
    });
    expect(await code(client.search({}))).toBe('resolved');
    const strict = createViewerClient({
      endpoint,
      getToken: async () => viewerToken({ tenantId: Math.random().toString() }),
      fetch: async () => json({}, 401),
    });
    expect(await code(strict.search({}))).toBe('scope_changed');
  });

  it('names each failure', async () => {
    const answer = (response: () => Response) => createViewerClient({ endpoint, getToken: async () => viewerToken(), fetch: async () => response() });
    expect(await code(answer(() => json({}, 403)).search({}))).toBe('forbidden');
    expect(await code(answer(() => json({}, 429)).search({}))).toBe('rate_limited');
    expect(await code(answer(() => json({}, 422)).search({}))).toBe('query_invalid');
    expect(await code(answer(() => json({}, 503)).search({}))).toBe('unavailable');
    expect(await code(answer(() => new Response('<html>')).search({}))).toBe('response_invalid');
    expect(await code(answer(() => json({ data: [] })).search({}))).toBe('response_invalid');
    const failing = createViewerClient({ endpoint, getToken: () => Promise.reject(new Error('offline')), fetch: vi.fn<typeof fetch>() });
    expect(await code(failing.search({}))).toBe('token_unavailable');
  });

  it('gives up on a backend that never answers', async () => {
    vi.useFakeTimers();
    const client = createViewerClient({ endpoint, getToken: () => new Promise(() => {}), fetch: vi.fn<typeof fetch>() });
    const result = code(client.search({}));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toBe('unavailable');
  });

  it('returns null for an unknown event, drops the payload and refuses another event', async () => {
    const detail = { event: auditEvent('a/b'), payload: { secret: 1 }, parents: [], childCount: 0, operationSize: 0 };
    const send = vi.fn<typeof fetch>(async () => json(detail));
    const client = createViewerClient({ endpoint, getToken: async () => viewerToken(), fetch: send });
    expect(await client.event('a/b')).not.toHaveProperty('payload');
    expect(send.mock.calls[0]?.[0]).toBe('https://audit.example.invalid/v1/events/a%2Fb');
    expect(await code(client.event('other'))).toBe('response_invalid');
    expect(await code(client.event('..'))).toBe('query_invalid');
    const missing = createViewerClient({ endpoint, getToken: async () => viewerToken(), fetch: async () => json({}, 404) });
    expect(await missing.event('gone')).toBeNull();
  });
});

describe('createViewerToken', () => {
  it('sends the key and scope to Logbird and returns only the token', async () => {
    const issued = viewerToken();
    const send = vi.fn<typeof fetch>(async () => json({ ...issued, extra: 1 }, 201));
    expect(await createViewerToken({ endpoint, readKey: 'lb_read_x', scope: { tenantId: 'biz_1' }, ttlSeconds: 60, fetch: send })).toEqual(issued);
    expect(send.mock.calls[0]?.[0]).toBe('https://audit.example.invalid/v1/viewer-tokens');
    expect(send.mock.calls[0]?.[1]).toMatchObject({ body: '{"scope":{"tenantId":"biz_1"},"ttlSeconds":60}' });
  });
  it('does not repeat the key when Logbird refuses', async () => {
    const error = await createViewerToken({ endpoint, readKey: 'lb_read_x', scope: { tenantId: 'b' }, fetch: async () => json({}, 403) }).catch(
      String,
    );
    expect(error).toContain('403');
    expect(error).not.toContain('lb_read_x');
  });
  it('refuses to run in a browser', async () => {
    vi.stubGlobal('window', {});
    await expect(createViewerToken({ endpoint, readKey: 'k', scope: { tenantId: 'b' } })).rejects.toThrow('server');
    vi.unstubAllGlobals();
  });
});
