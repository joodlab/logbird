import { type EventInput, Logbird } from '@logbird/sdk';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { expect, it, vi } from 'vitest';
import { type AuditVariables, logbird } from './index';

it('propagates delivery failure from adapter shutdown', async () => {
  const client = new Logbird({ endpoint: 'http://unused', apiKey: 'fake', maxRetries: 0 });
  const capture = logbird({ client });
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 500 }));
  try {
    client.track({ action: 'failed' });
    await expect(capture.shutdown()).rejects.toThrow();
  } finally {
    fetch.mockRestore();
  }
});

it('bounds resolver waits within the client shutdown budget and counts reserved captures', async () => {
  vi.useFakeTimers();
  try {
    const onDrop = vi.fn();
    const client = new Logbird({ endpoint: 'http://unused', apiKey: 'fake', maxQueueSize: 1, shutdownTimeoutMs: 25, onDrop });
    const actor = vi.fn(() => new Promise<undefined>(() => undefined));
    const capture = logbird({ client, actor });
    const app = new Hono<{ Variables: AuditVariables }>();
    app.use(capture);
    app.get('/', (c) => {
      c.var.audit('waiting');
      c.var.audit('overflow');
      return c.text('ok');
    });
    await app.request('/');
    const closing = expect(capture.shutdown()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(25);
    await closing;
    expect(actor).toHaveBeenCalledOnce();
    expect(onDrop.mock.calls.map(([event, details]) => [event.action, details.reason, details.mayBeStored])).toEqual([
      ['overflow', 'queue_full', false],
      ['waiting', 'shutdown', false],
    ]);
  } finally {
    vi.useRealTimers();
  }
}, 500);

it('counts a capture preparation failure by the returned id', async () => {
  const onDrop = vi.fn();
  const client = new Logbird({ endpoint: 'http://unused', apiKey: 'fake', onDrop });
  const capture = logbird({ client });
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(capture);
  app.get('/', (c) =>
    c.text(
      c.var.audit('failed', {
        context: {
          get operationId(): string {
            throw new Error('fixture');
          },
        },
      }),
    ),
  );
  const id = await (await app.request('/')).text();
  await capture.shutdown();
  expect(onDrop).toHaveBeenCalledWith({ action: 'failed', id }, { reason: 'invalid', mayBeStored: false });
});

it('sends the id returned by audit for a blank input even if beforeSend changes it', async () => {
  const client = new Logbird({ endpoint: 'http://unused', apiKey: 'fake', beforeSend: (event) => ({ ...event, id: 'hook' }) });
  const capture = logbird({ client });
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(capture);
  app.get('/', (c) => c.text(c.var.audit('test.audit', { id: '   ' })));
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const id = JSON.parse(String(init?.body)).events[0].id;
    return Response.json({ accepted: 1, ids: [id], rejected: [], warnings: [] }, { status: 202 });
  });
  try {
    const id = await (await app.request('/')).text();
    await capture.shutdown();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).events[0].id).toBe(id);
  } finally {
    fetch.mockRestore();
  }
});

// Enabled clients drain pending auto-tracking on shutdown. Inspect each prepared event before transport.
function inspectCaptures() {
  const events: EventInput[] = [];
  const client = new Logbird({
    endpoint: 'http://unused',
    apiKey: 'fake',
    beforeSend(event) {
      events.push(event);
      return null;
    },
  });
  return { client, events };
}

it('isolates concurrent requests, merges causation and auto-tracks mutations', async () => {
  const { client, events } = inspectCaptures();
  const app = new Hono<{ Variables: AuditVariables }>();
  const capture = logbird({
    client,
    actor: (c) => ({ id: c.req.header('user') }),
    tenant: () => ({ id: 'tenant' }),
    useOperationHeader: true,
    autoTrack: {},
  });
  app.use(capture);
  app.post('/', async (c) => {
    await Promise.resolve();
    c.var.audit('record.updated', { context: { parentEventId: 'parent' } });
    return c.text('ok');
  });
  await Promise.all(['alice', 'bob'].map((user) => app.request('/', { method: 'POST', headers: { user, 'x-logbird-operation': user } })));
  await capture.shutdown();
  expect(events).toHaveLength(4);
  for (const event of events) expect(event.context?.operationId).toBe(event.actor?.id);
  expect(events.filter((event) => event.action === 'record.updated').map((event) => event.context?.parentEventId)).toEqual(['parent', 'parent']);
});
it('preserves host success when resolver and diagnostic hook throw', async () => {
  const client = new Logbird({ endpoint: 'http://unused', apiKey: 'fake' });
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(
    logbird({
      client,
      actor: () => {
        throw new Error('identity');
      },
      tenant: () => undefined,
      onError: () => {
        throw new Error('hook');
      },
    }),
  );
  app.get('/', (c) => {
    c.var.audit('x');
    return c.text('ok');
  });
  expect((await app.request('/')).status).toBe(200);
});
it('registers edge flush without blocking the response', async () => {
  const client = new Logbird({ endpoint: 'http://unused', apiKey: 'fake' });
  const flush = vi.spyOn(client, 'flush').mockResolvedValue();
  const waitUntil = vi.fn();
  const app = new Hono();
  app.use(logbird({ client, actor: () => undefined, tenant: () => undefined }));
  app.get('/', (c) => c.text('ok'));
  await app.fetch(
    new Request('http://local/'),
    {},
    {
      waitUntil,
      passThroughOnException() {
        /* unused in this test */
      },
      props: {},
    },
  );
  expect(waitUntil).toHaveBeenCalledTimes(1);
  expect(flush).toHaveBeenCalledOnce();
});

it('sees per-route guard identity and host request ids in explicit and automatic events', async () => {
  const { client, events } = inspectCaptures();
  const app = new Hono<{ Variables: AuditVariables & { user: string; requestId: string } }>();
  const capture = logbird({
    client,
    actor: (c) => (c.get('user') ? { id: c.get('user') } : undefined),
    requestId: (c) => c.get('requestId'),
    autoTrack: {},
  });
  app.use(capture);
  app.post(
    '/',
    async (c, next) => {
      c.set('user', 'guard-user');
      c.set('requestId', 'host-request');
      await next();
    },
    (c) => {
      c.var.audit('guard.event');
      return c.text('ok');
    },
  );
  await app.request('/', { method: 'POST' });
  await capture.shutdown();
  expect(events).toHaveLength(2);
  for (const event of events) expect(event).toMatchObject({ actor: { id: 'guard-user' }, context: { requestId: 'host-request' } });
});

it('edge waitUntil waits for async identity before flushing', async () => {
  const client = new Logbird({ enabled: false });
  const track = vi.spyOn(client, 'track');
  const flush = vi.spyOn(client, 'flush');
  let resolve!: (actor: { id: string }) => void;
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(
    logbird({
      client,
      actor: () =>
        new Promise<{ id: string }>((done) => {
          resolve = done;
        }),
    }),
  );
  app.post('/', (c) => {
    c.var.audit('edge');
    return c.text('ok');
  });
  const waitUntil = vi.fn();
  const response = await app.fetch(
    new Request('http://host/', { method: 'POST' }),
    {},
    {
      waitUntil,
      passThroughOnException() {
        /* unused by this fixture */
      },
      props: {},
    },
  );
  expect(response.status).toBe(200);
  expect(flush).not.toHaveBeenCalled();
  resolve({ id: 'edge-user' });
  await waitUntil.mock.calls[0]?.[0];
  expect(track.mock.calls[0]?.[0].actor?.id).toBe('edge-user');
  expect(flush).toHaveBeenCalledOnce();
});

it('reports resolver exceptions by stable code without their message or cause', async () => {
  const client = new Logbird({ enabled: false });
  const onError = vi.fn();
  const marker = 'fixture-private-value';
  const capture = logbird({
    client,
    onError,
    actor: () => {
      throw new Error(marker, { cause: marker });
    },
  });
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(capture);
  app.get('/', (c) => c.text(c.var.audit('fixture.audit')));
  expect((await app.request('/')).status).toBe(200);
  await capture.shutdown();
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'capture_resolver_failed' }));
  const error = onError.mock.calls[0]?.[0];
  expect(error.message).not.toContain(marker);
  expect(error.cause).toBeUndefined();
});

it('refuses oversized captures before running Hono resolvers', async () => {
  const actor = vi.fn();
  const client = new Logbird({ endpoint: 'http://unused', apiKey: 'fake' });
  const capture = logbird({ client, actor });
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(capture);
  app.get('/', (c) => c.text(c.var.audit('fixture.audit', { metadata: { token: 'a'.repeat(2 * 1024 * 1024) } })));
  expect((await app.request('/')).status).toBe(200);
  await capture.shutdown();
  expect(actor).not.toHaveBeenCalled();
  expect(client.droppedByReason).toEqual({ input_too_large: 1 });
});

it('refuses an oversized Hono action before invoking the resolvers', async () => {
  const actor = vi.fn();
  const client = new Logbird({ endpoint: 'http://unused', apiKey: 'fake' });
  const capture = logbird({ client, actor });
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(capture);
  app.get('/', (c) => c.text(c.var.audit('a'.repeat(2 * 1024 * 1024))));
  expect((await app.request('/')).status).toBe(200);
  await capture.shutdown();
  expect(actor).not.toHaveBeenCalled();
  expect(client.droppedByReason).toEqual({ input_too_large: 1 });
});

it('counts the automatic event when the Hono skip hook throws', async () => {
  const onDrop = vi.fn();
  const client = new Logbird({ endpoint: 'http://unused', apiKey: 'fake', onDrop });
  const capture = logbird({
    client,
    autoTrack: {
      skip: () => {
        throw new Error('fixture-private-value');
      },
    },
  });
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(capture);
  app.post('/', (c) => c.text('ok'));
  expect((await app.request('/', { method: 'POST' })).status).toBe(200);
  await capture.shutdown();
  expect(client.droppedByReason).toEqual({ invalid: 1 });
  expect(onDrop).toHaveBeenCalledWith(expect.objectContaining({ action: 'http.post' }), { reason: 'invalid', mayBeStored: false });
});

it('autoTrack records duration, event count and a safe summary of a thrown error', async () => {
  const client = new Logbird({ enabled: false });
  const track = vi.spyOn(client, 'track');
  const capture = logbird({ client, autoTrack: {} });
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(capture);
  app.post('/plain', () => {
    throw new Error('fixture-private-message');
  });
  app.post('/http', (c) => {
    c.var.audit('room.checked');
    throw new HTTPException(409, { message: 'fixture-private-message' });
  });
  app.post('/ok', (c) => {
    c.var.audit.set({ metadata: { flow: 'fixture' } });
    c.var.audit('room.created');
    return c.text('ok', 201);
  });
  expect((await app.request('/plain', { method: 'POST' })).status).toBe(500);
  expect((await app.request('/http', { method: 'POST' })).status).toBe(409);
  expect((await app.request('/ok', { method: 'POST' })).status).toBe(201);
  await capture.shutdown();
  const requests = track.mock.calls.map(([event]) => event).filter((event) => event.action === 'http.post');
  expect(requests.map((event) => [event.outcome, event.metadata])).toEqual([
    ['failure', { path: '/plain', status: 500, durationMs: expect.any(Number), events: 0, error: { name: 'Error' } }],
    ['failure', { path: '/http', status: 409, durationMs: expect.any(Number), events: 1, error: { name: 'HTTPException', status: 409 } }],
    ['success', { flow: 'fixture', path: '/ok', status: 201, durationMs: expect.any(Number), events: 1 }],
  ]);
  expect(JSON.stringify(track.mock.calls)).not.toContain('fixture-private-message');
});

it('autoTrack includes the error message only on request, cut to 256 characters', async () => {
  const client = new Logbird({ enabled: false });
  const track = vi.spyOn(client, 'track');
  const capture = logbird({ client, autoTrack: { includeErrorMessage: true } });
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(capture);
  app.delete('/', () => {
    throw new Error('m'.repeat(400));
  });
  await app.request('/', { method: 'DELETE' });
  await capture.shutdown();
  expect(track.mock.calls[0]?.[0].metadata?.error).toEqual({ name: 'Error', message: 'm'.repeat(256) });
});

it('autoTrack.asParent puts the request event at the root of its events', async () => {
  const client = new Logbird({ enabled: false });
  const track = vi.spyOn(client, 'track');
  const capture = logbird({ client, autoTrack: { asParent: true } });
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(capture);
  app.patch('/rooms/:id', (c) => {
    const changed = c.var.audit('room.rate_changed');
    c.var.audit('room.repriced', { context: { parentEventId: changed } });
    return c.text('ok');
  });
  await app.request('/rooms/1', { method: 'PATCH' });
  await capture.shutdown();
  const [changed, repriced, request] = track.mock.calls.map(([event]) => event);
  expect(request).toMatchObject({ action: 'http.patch', metadata: { events: 2, status: 200 } });
  expect(request?.context?.parentEventId).toBeUndefined();
  expect(changed?.context?.parentEventId).toBe(request?.id);
  expect(repriced?.context?.parentEventId).toBe(changed?.id);
});

// --- PR #433 review fixes (item 4) ---

it('4 without autoTrack the middleware never reads c.res and keeps the returned Response', async () => {
  const client = new Logbird({ enabled: false });
  const capture = logbird({ client });
  const app = new Hono<{ Variables: AuditVariables }>();
  let reads = -1;
  app.use(async (_c, next) => {
    await next();
    expect(reads).toBe(0);
  });
  app.use(capture);
  app.use(async (c, next) => {
    await next();
    // From here on, count what the logbird middleware reads while it finishes.
    const proto = Object.getPrototypeOf(c);
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'res') as PropertyDescriptor;
    reads = 0;
    Object.defineProperty(c, 'res', {
      configurable: true,
      get() {
        reads++;
        return descriptor.get?.call(c);
      },
      set(value) {
        descriptor.set?.call(c, value);
      },
    });
  });
  const response = new Response('kept', { status: 202 });
  app.post('/', () => response);
  const result = await app.request('/', { method: 'POST' });
  expect(result.status).toBe(202);
  expect(await result.text()).toBe('kept');
  await capture.shutdown();
});

it('4 keeps exact method matching: methods ["post"] tracks nothing, as before', async () => {
  const client = new Logbird({ enabled: false });
  const track = vi.spyOn(client, 'track');
  const capture = logbird({ client, autoTrack: { methods: ['post'] } });
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(capture);
  app.post('/', (c) => c.text('ok'));
  await app.request('/', { method: 'POST' });
  await capture.shutdown();
  expect(track).not.toHaveBeenCalled();
});

it('4 a throwing option never fails the request', async () => {
  const client = new Logbird({ enabled: false });
  const onError = vi.fn();
  const options = { client, onError } as Parameters<typeof logbird>[0];
  Object.defineProperty(options, 'autoTrack', {
    get() {
      throw new Error('fixture');
    },
  });
  const methods = Object.defineProperty({}, 'methods', {
    get() {
      throw new Error('fixture');
    },
  });
  for (const capture of [logbird(options), logbird({ client, onError, autoTrack: methods })]) {
    const app = new Hono<{ Variables: AuditVariables }>();
    app.use(capture);
    app.post('/', (c) => c.text('ok'));
    const response = await app.request('/', { method: 'POST' });
    expect(response.status).toBe(200);
    await capture.shutdown();
  }
  await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
});

it('4 a non-Error throw escaping next() is recorded without a placeholder status and re-thrown unchanged', async () => {
  const client = new Logbird({ enabled: false });
  const track = vi.spyOn(client, 'track');
  const capture = logbird({ client, autoTrack: {} });
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(capture);
  const thrown = { reason: 'fixture-non-error' };
  app.post('/', () => {
    throw thrown;
  });
  await expect(app.request('/', { method: 'POST' })).rejects.toBe(thrown);
  await capture.shutdown();
  const request = track.mock.calls.map(([event]) => event).find((event) => event.action === 'http.post');
  expect(request?.outcome).toBe('failure');
  expect(request?.metadata).toEqual({ path: '/', durationMs: expect.any(Number), events: 0, error: { name: 'Error' } });
});

it('final 2 a handler that returns no response is recorded as a failure without a status', async () => {
  const client = new Logbird({ enabled: false });
  const track = vi.spyOn(client, 'track');
  const capture = logbird({ client, autoTrack: {} });
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(capture);
  app.post('/', (() => undefined) as never);
  const response = await app.request('/', { method: 'POST' });
  expect(response.status).toBe(500);
  await capture.shutdown();
  const request = track.mock.calls.map(([event]) => event).find((event) => event.action === 'http.post');
  expect(request?.outcome).toBe('failure');
  expect(request?.metadata).toEqual({ path: '/', durationMs: expect.any(Number), events: 0 });
});

// --- #399 option getters and the edge execution context ---

const throwingGetter = (target: object, key: string) =>
  Object.defineProperty(target, key, {
    enumerable: true,
    get() {
      throw new Error('fixture-option-getter');
    },
  });
const executionContext = (waitUntil: (promise: Promise<unknown>) => void) => ({
  waitUntil,
  passThroughOnException() {
    /* unused by these fixtures */
  },
  props: {},
});

it('a throwing onError getter never fails the request while another option failure is reported', async () => {
  const client = new Logbird({ enabled: false });
  const options = { client } as Parameters<typeof logbird>[0];
  throwingGetter(options, 'autoTrack');
  throwingGetter(options, 'onError');
  const capture = logbird(options);
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(capture);
  app.post('/', (c) => c.text(c.var.audit('fixture.audit')));
  const response = await app.request('/', { method: 'POST' });
  expect(response.status).toBe(200);
  await capture.shutdown();
});

it('a waitUntil that throws still answers the request, reports it and keeps delivering', async () => {
  const client = new Logbird({ enabled: false });
  const flush = vi.spyOn(client, 'flush');
  const onError = vi.fn();
  const capture = logbird({ client, onError });
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(capture);
  app.post('/', (c) => c.text(c.var.audit('fixture.audit')));
  const response = await app.fetch(
    new Request('http://host/', { method: 'POST' }),
    {},
    executionContext(() => {
      throw new Error('fixture-wait-until');
    }),
  );
  expect(response.status).toBe(200);
  await vi.waitFor(() => expect(flush).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
  expect(JSON.stringify(onError.mock.calls)).not.toContain('fixture-wait-until');
  await capture.shutdown();
});

it('the promise handed to waitUntil settles when flush fails and the onError getter throws', async () => {
  const client = new Logbird({ enabled: false });
  vi.spyOn(client, 'flush').mockRejectedValue(new Error('fixture-flush'));
  const options = { client } as Parameters<typeof logbird>[0];
  throwingGetter(options, 'onError');
  const capture = logbird(options);
  const app = new Hono<{ Variables: AuditVariables }>();
  app.use(capture);
  app.post('/', (c) => c.text(c.var.audit('fixture.audit')));
  const waitUntil = vi.fn();
  const response = await app.fetch(new Request('http://host/', { method: 'POST' }), {}, executionContext(waitUntil));
  expect(response.status).toBe(200);
  await expect(waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined();
  await capture.shutdown();
});
