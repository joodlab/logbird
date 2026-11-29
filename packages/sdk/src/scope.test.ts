import { afterEach, expect, it, vi } from 'vitest';
import { defineActions, type EventInput, Logbird } from './index';
import { captureRequest, createAudit, jobAudit, summarizeError, typedAudit } from './integration';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
function fixture(options: ConstructorParameters<typeof Logbird>[0] = { enabled: false }) {
  const client = new Logbird(options);
  const track = vi.spyOn(client, 'track');
  const events = () => track.mock.calls.map(([event]) => event);
  return { client, track, events };
}
/** An enabled client whose deliveries are acknowledged in memory. */
function acknowledged(onWarning = vi.fn()) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const events = JSON.parse(String(init.body)).events as { id: string }[];
      return Response.json({ accepted: events.length, ids: events.map((event) => event.id), rejected: [], warnings: [] }, { status: 202 });
    }),
  );
  return { ...fixture({ endpoint: 'http://logbird.test', apiKey: 'fixture', onWarning }), onWarning };
}

it('set() adds to later events only, with per-event > set() > resolvers > defaults', async () => {
  const { client, events } = fixture({ enabled: false, defaults: { metadata: { region: 'default', plan: 'default' } } });
  const audit = await createAudit(
    { client, actor: () => ({ type: 'user', id: 'resolved-user' }), tenant: () => ({ id: 'resolved-tenant' }) },
    {},
    new Request('http://host'),
  );
  audit('before.set');
  audit.set({ tenant: { id: 'scoped-tenant' }, metadata: { plan: 'pro', step: 1 }, context: { feature: 'checkout' } });
  audit.set({ metadata: { step: 2 } });
  audit('after.set');
  audit('event.wins', { tenant: { id: 'event-tenant' }, metadata: { step: 3 }, context: { feature: 'event' } });
  await audit.pending();
  const [before, after, own] = events();
  expect(before).toMatchObject({ tenant: { id: 'resolved-tenant' }, actor: { id: 'resolved-user' } });
  expect(before?.metadata).toBeUndefined();
  expect(after).toMatchObject({ tenant: { id: 'scoped-tenant' }, actor: { id: 'resolved-user' }, metadata: { plan: 'pro', step: 2 } });
  expect(after?.context?.feature).toBe('checkout');
  expect(own).toMatchObject({ tenant: { id: 'event-tenant' }, metadata: { plan: 'pro', step: 3 }, context: { feature: 'event' } });
  await client.shutdown();
});

it('set() snapshots values, never changes correlation ids and never throws', async () => {
  const onError = vi.fn();
  const { client, events } = fixture();
  const audit = await createAudit({ client, onError }, {}, new Request('http://host'));
  const metadata = { step: 1 };
  audit.set({ metadata, context: { operationId: 'forged', requestId: 'forged', traceId: 'forged' } as never });
  metadata.step = 2;
  expect(() =>
    audit.set({
      get metadata(): Record<string, unknown> {
        throw new Error('fixture');
      },
    }),
  ).not.toThrow();
  audit.set(null as never);
  audit('scoped');
  await audit.pending();
  const [event] = events();
  expect(event?.metadata).toEqual({ step: 1 });
  expect(event?.context?.operationId).not.toBe('forged');
  expect(event?.context?.requestId).not.toBe('forged');
  expect(event?.context?.traceId).toBeUndefined();
  await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'capture_failed' })));
  await client.shutdown();
});

it('set() actor replaces the resolved actor, and later carriers carry it', async () => {
  const { client, events } = fixture();
  const audit = await createAudit({ client, actor: () => ({ type: 'user', id: 'session' }) }, {}, new Request('http://host'));
  audit.set({ actor: { type: 'api_key', id: 'key-1' }, context: { parentEventId: 'evt-parent' } });
  audit('as.key');
  const carrier = await audit.carrier();
  await audit.pending();
  expect(events()[0]?.actor).toEqual({ type: 'api_key', id: 'key-1' });
  expect(carrier).toMatchObject({ actor: { type: 'api_key', id: 'key-1' }, parentEventId: 'evt-parent' });
  await client.shutdown();
});

it('jobAudit has set() too', async () => {
  const { client, events } = fixture();
  const audit = jobAudit({ client, job: { id: 1, queueName: 'exports' } });
  audit.set({ metadata: { batch: 'b-1' }, tenant: { id: 'job-tenant' } });
  audit('export.completed');
  await audit.pending();
  expect(events()[0]).toMatchObject({ metadata: { batch: 'b-1' }, tenant: { id: 'job-tenant' }, executor: { type: 'worker' } });
  await client.shutdown();
});

it('reads edge geo headers only for the named preset', async () => {
  const { client, events } = fixture();
  const headers = {
    'cf-ipcountry': 'pt',
    'x-vercel-ip-country': 'ES',
    'x-vercel-ip-country-region': 'MD',
    'x-vercel-ip-city': 'S%C3%A3o%20Paulo',
  };
  const request = () => new Request('http://host', { headers });
  for (const geo of [undefined, 'cloudflare', 'vercel', 'other'] as const) {
    const audit = await createAudit({ client, geo: geo as never }, {}, request());
    audit(`geo.${geo}`);
    await audit.pending();
  }
  const [off, cloudflare, vercel, other] = events().map((event) => event.context?.geo);
  expect(off).toBeUndefined();
  expect(cloudflare).toEqual({ country: 'PT' });
  expect(vercel).toEqual({ country: 'ES', region: 'MD', city: 'São Paulo' });
  expect(other).toBeUndefined();
  for (const value of ['XX', 'T1', 'Portugal', '']) {
    const audit = await createAudit({ client, geo: 'cloudflare' }, {}, new Request('http://host', { headers: { 'cf-ipcountry': value } }));
    audit('geo.ignored');
    await audit.pending();
    expect(events().at(-1)?.context?.geo).toBeUndefined();
  }
  const bad = await createAudit({ client, geo: 'vercel' }, {}, new Request('http://host', { headers: { 'x-vercel-ip-city': '%E0%A4%A' } }));
  bad('geo.undecodable');
  await bad.pending();
  expect(events().at(-1)?.context?.geo).toBeUndefined();
  await client.shutdown();
});

it('a geo resolver runs per event; the event and set() win over it', async () => {
  const { client, events } = fixture();
  const audit = await createAudit({ client, geo: () => ({ country: 'FR' }) }, {}, new Request('http://host'));
  audit('resolved');
  audit('own', { context: { geo: { country: 'DE' } } });
  audit.set({ context: { geo: { country: 'IT' } } });
  audit('scoped');
  await audit.pending();
  // A resolver is awaited, so the resolved event is tracked after the others.
  expect(Object.fromEntries(events().map((event) => [event.action, event.context?.geo?.country]))).toEqual({
    resolved: 'FR',
    own: 'DE',
    scoped: 'IT',
  });
  await client.shutdown();
});

it('the request event records status, duration, event count and a safe error summary', async () => {
  const { client, events } = fixture();
  const capture = await captureRequest({ client }, {}, new Request('http://host/rooms', { method: 'POST' }), {});
  capture.audit('room.created');
  capture.audit('room.priced');
  const error = Object.assign(new Error('secret detail for fixture'), { name: 'ConflictError', code: 'P2002', status: 409, stack: 'stack' });
  capture.finish({ status: 409, path: '/rooms', error });
  capture.finish({ status: 409, path: '/rooms', error });
  await capture.audit.pending();
  const request = events().at(-1) as EventInput;
  expect(events()).toHaveLength(3);
  expect(request).toMatchObject({ action: 'http.post', outcome: 'failure' });
  expect(request.metadata).toEqual({
    path: '/rooms',
    status: 409,
    durationMs: expect.any(Number),
    events: 2,
    error: { name: 'ConflictError', code: 'P2002', status: 409 },
  });
  expect(JSON.stringify(request)).not.toContain('secret detail');
  await client.shutdown();
});

it('summarizes errors without stack, with the message only on request', () => {
  class HTTPException extends Error {
    status = 404;
  }
  expect(summarizeError(new HTTPException('not here'))).toEqual({ name: 'HTTPException', status: 404 });
  expect(summarizeError(new HTTPException('x'.repeat(300)), true).message).toHaveLength(256);
  expect(summarizeError('thrown text')).toEqual({ name: 'Error' });
  expect(summarizeError({ statusCode: 999, code: { nested: true } })).toEqual({ name: 'Error' });
  const hostile = new Proxy(
    {},
    {
      get() {
        throw new Error('fixture');
      },
      getPrototypeOf() {
        throw new Error('fixture');
      },
    },
  );
  expect(summarizeError(hostile, true)).toEqual({ name: 'Error' });
});

it('asParent nests the request events under the request event, sent last and dated first', async () => {
  const { client, events } = fixture();
  const capture = await captureRequest({ client }, {}, new Request('http://host', { method: 'DELETE' }), { asParent: true });
  const child = capture.audit('booking.cancelled');
  capture.audit('booking.refunded', { context: { parentEventId: child } });
  const carrier = await capture.audit.carrier();
  capture.finish({ status: 204, path: '/bookings/1' });
  await capture.audit.pending();
  const [cancelled, refunded, request] = events();
  expect(request?.action).toBe('http.delete');
  expect(request?.context?.parentEventId).toBeUndefined();
  expect(cancelled?.context?.parentEventId).toBe(request?.id);
  expect(refunded?.context?.parentEventId).toBe(child);
  expect(carrier.parentEventId).toBe(request?.id);
  expect(Date.parse(String(request?.occurredAt))).toBeLessThanOrEqual(Date.parse(String(cancelled?.occurredAt)));
  await client.shutdown();
});

it('without asParent the tree is unchanged, and untracked or skipped requests send nothing', async () => {
  const { client, events } = fixture();
  const plain = await captureRequest({ client }, {}, new Request('http://host', { method: 'POST' }), {});
  plain.audit('record.created');
  plain.finish({ status: 201, path: '/' });
  const get = await captureRequest({ client }, {}, new Request('http://host'), { asParent: true });
  get.audit('record.read');
  get.finish({ status: 200, path: '/' });
  const skipped = await captureRequest({ client }, {}, new Request('http://host', { method: 'POST' }), { asParent: true, skip: () => true });
  skipped.audit('record.skipped');
  skipped.finish({ status: 200, path: '/' });
  await Promise.all([plain.audit.pending(), get.audit.pending(), skipped.audit.pending()]);
  expect(events().map((event) => [event.action, event.context?.parentEventId])).toEqual([
    ['record.created', undefined],
    ['http.post', undefined],
    ['record.read', undefined],
    ['record.skipped', undefined],
  ]);
  await client.shutdown();
});

const actions = defineActions({
  'booking.cancelled': { targets: ['booking'], description: 'A booking was cancelled.' },
  'room.rate_changed': { targets: ['room'], optionalTargets: ['hotel'], changes: true },
  'session.started': {},
});

it('the catalogue lists its actions for docs', () => {
  expect(actions.list()).toEqual([
    { action: 'booking.cancelled', targets: ['booking'], optionalTargets: [], changes: false, description: 'A booking was cancelled.' },
    { action: 'room.rate_changed', targets: ['room'], optionalTargets: ['hotel'], changes: true },
    { action: 'session.started', targets: [], optionalTargets: [], changes: false },
  ]);
  expect(actions.has('booking.cancelled')).toBe(true);
  expect(actions.has('booking.canceled')).toBe(false);
  expect(Object.isFrozen(actions.definitions)).toBe(true);
});

it('a typed audit refuses unknown actions and missing targets at compile time', async () => {
  const { client, events } = fixture();
  const audit = typedAudit(await createAudit({ client }, {}, new Request('http://host')), actions, { validate: false });
  audit('booking.cancelled', { targets: [{ type: 'booking', id: 1 }] });
  audit('room.rate_changed', {
    targets: [
      { type: 'room', id: 2 },
      { type: 'hotel', id: 3 },
    ],
    changes: [{ field: 'rate', before: 1, after: 2 }],
  });
  audit('session.started');
  // @ts-expect-error misspelt action
  audit('booking.canceled', { targets: [{ type: 'booking', id: 1 }] });
  // @ts-expect-error the booking target is required
  audit('booking.cancelled');
  // @ts-expect-error a target type the entry does not declare
  audit('booking.cancelled', { targets: [{ type: 'guest', id: 1 }] });
  // @ts-expect-error changes are required
  audit('room.rate_changed', { targets: [{ type: 'room', id: 2 }] });
  audit.untyped('outside.catalogue');
  await audit.pending();
  expect(events()).toHaveLength(8);
  await client.shutdown();
});

it('in development a typed audit warns at runtime and still sends the event', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  const { client, events, onWarning } = acknowledged();
  const audit = typedAudit(await createAudit({ client }, {}, new Request('http://host')), actions);
  const loose = audit as unknown as (action: string, event?: Partial<EventInput>) => string;
  loose('booking.canceled');
  loose('booking.cancelled', { targets: [{ type: 'guest', id: 1 }] });
  loose('room.rate_changed', { targets: [{ type: 'room', id: 1 }], changes: [] });
  audit('booking.cancelled', { targets: [{ type: 'booking', id: 1 }] });
  await audit.pending();
  await client.shutdown();
  expect(events()).toHaveLength(4);
  expect(onWarning.mock.calls.map(([warning]) => warning)).toEqual([
    { code: 'action_unknown', field: 'action', action: 'booking.canceled' },
    { code: 'action_targets_missing', field: 'targets', action: 'booking.cancelled', missing: ['booking'] },
    { code: 'action_changes_missing', field: 'changes', action: 'room.rate_changed' },
  ]);
});

it('a typed audit does not validate in production or without NODE_ENV', async () => {
  for (const env of ['production', undefined]) {
    vi.stubEnv('NODE_ENV', env as never);
    if (env === undefined) delete process.env.NODE_ENV;
    const { client, onWarning } = acknowledged();
    const audit = typedAudit(await createAudit({ client }, {}, new Request('http://host')), actions);
    (audit as unknown as (action: string) => string)('booking.canceled');
    await audit.pending();
    await client.shutdown();
    expect(onWarning).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  }
});
