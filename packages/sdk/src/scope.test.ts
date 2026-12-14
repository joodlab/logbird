import { EVENT_LIMITS } from '@logbird/contracts';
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

it('preserves explicit producer extensions but only takes known fields from a geo resolver', async () => {
  const { client } = acknowledged();
  const context = {
    client: { browser: { channel: 'beta' }, os: { build: '7' }, device: 'tv', features: ['hdr'] },
    geo: { country: 'TN', siteCode: 'office-2' },
  } satisfies EventInput['context'];
  client.track({ action: 'direct', context });
  const audit = await createAudit(
    { client, geo: () => ({ country: 'TN', latitude: 1, longitude: 2, ip: '192.0.2.1' }) },
    {},
    new Request('http://host'),
  );
  audit('resolved');
  audit.set({ context });
  audit('scoped');
  audit('own', { context: { geo: { siteCode: 'own', region: 'x'.repeat(129), toJSON: () => ({ country: 'invalid' }) } } });
  await audit.pending();
  await client.shutdown();
  const sent = Object.fromEntries(sentEvents().map((event) => [event.action, event.context]));
  expect(sent.direct).toEqual(context);
  expect(sent.resolved?.geo).toEqual({ country: 'TN' });
  expect(sent.scoped).toMatchObject(context);
  expect(sent.own?.geo).toEqual({ siteCode: 'own' });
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
  capture.finish(() => ({ status: 409, path: '/rooms', error }));
  capture.finish(() => ({ status: 409, path: '/rooms', error }));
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
  capture.finish(() => ({ status: 204, path: '/bookings/1' }));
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
  plain.finish(() => ({ status: 201, path: '/' }));
  const get = await captureRequest({ client }, {}, new Request('http://host'), { asParent: true });
  get.audit('record.read');
  get.finish(() => ({ status: 200, path: '/' }));
  const skipped = await captureRequest({ client }, {}, new Request('http://host', { method: 'POST' }), { asParent: true, skip: () => true });
  skipped.audit('record.skipped');
  skipped.finish(() => ({ status: 200, path: '/' }));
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
    { code: 'action_targets_unexpected', field: 'targets', action: 'booking.cancelled', unexpected: ['guest'] },
    { code: 'action_changes_missing', field: 'changes', action: 'room.rate_changed' },
  ]);
});

it('checks only indexed targets in the catalogue and reports an excess once (#437)', async () => {
  const { client, onWarning, events } = acknowledged();
  const audit = typedAudit(await createAudit({ client }, {}, new Request('http://host')), actions, { validate: true });
  const targets = Array.from({ length: EVENT_LIMITS.targets }, (_, id) => ({ type: 'hotel' as const, id }));
  const loose = audit as unknown as (action: string, event: Partial<EventInput>) => string;
  loose('room.rate_changed', { targets: [...targets, { type: 'room', id: ' outside ' }], changes: [{ field: 'rate' }] });
  await audit.pending();
  await client.shutdown();
  expect(events()[0]?.targets).toHaveLength(EVENT_LIMITS.targets + 1);
  expect(onWarning.mock.calls.map(([warning]) => warning)).toEqual([
    { code: 'action_targets_missing', field: 'targets', action: 'room.rate_changed', missing: ['room'] },
    { code: 'party_id_normalization', field: 'targets' },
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

// --- PR #433 review fixes ---
/** The events as the client sends them (after defaults), from an acknowledged fetch. */
function sentEvents() {
  const fetcher = globalThis.fetch as unknown as { mock: { calls: [string, RequestInit][] } };
  return fetcher.mock.calls.flatMap(([, init]) => JSON.parse(String(init.body)).events as EventInput[]);
}

it('1 set() copies deeply at call time, so later mutation reaches no event or carrier', async () => {
  const { client, events } = fixture();
  const audit = await createAudit({ client }, {}, new Request('http://host'));
  const tenant = { id: 'tenant-a', plan: { tier: 'pro' } };
  const metadata = { nested: { step: 1 } };
  audit.set({ tenant, metadata });
  tenant.id = 'tenant-b';
  tenant.plan.tier = 'free';
  metadata.nested.step = 2;
  audit('scoped');
  const carrier = await audit.carrier();
  await audit.pending();
  expect(events()[0]).toMatchObject({ tenant: { id: 'tenant-a', plan: { tier: 'pro' } }, metadata: { nested: { step: 1 } } });
  expect(carrier.tenant).toEqual({ id: 'tenant-a', plan: { tier: 'pro' } });
  await client.shutdown();
});

it('1 a set() value that cannot be serialized fails that call only and later events are still sent', async () => {
  const onError = vi.fn();
  const { client, events } = acknowledged();
  const audit = await createAudit({ client, onError }, {}, new Request('http://host'));
  audit.set({ metadata: { plan: 'pro' } });
  audit.set({ metadata: { big: 10n } });
  audit('after.bad.set');
  await audit.pending();
  await client.shutdown();
  expect(events()[0]?.metadata).toEqual({ plan: 'pro' });
  expect(sentEvents().map((event) => event.action)).toEqual(['after.bad.set']);
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'capture_failed' }));
});

it('1 a context toJSON cannot bring back or erase the correlation ids', async () => {
  const { client, events } = fixture();
  const audit = await createAudit({ client }, {}, new Request('http://host'));
  audit.set({ context: { toJSON: () => ({ operationId: 'forged', feature: 'x' }) } as never });
  audit('scoped');
  await audit.pending();
  const [event] = events();
  expect(event?.context?.feature).toBe('x');
  expect(event?.context?.operationId).not.toBe('forged');
  expect(event?.context?.operationId).toEqual(expect.any(String));
  expect(event?.context?.toJSON).toBeUndefined();
  await client.shutdown();
});

it('2 client defaults for context and parties survive the request and job envelopes', async () => {
  acknowledged();
  const client = new Logbird({
    endpoint: 'http://logbird.test',
    apiKey: 'fixture',
    defaults: { tenant: { id: 'default-tenant' }, context: { geo: { country: 'DE' }, parentEventId: 'default-parent', traceId: 'default-trace' } },
  });
  const audit = await createAudit({ client }, {}, new Request('http://host'));
  audit('request.event');
  await audit.pending();
  const job = jobAudit({ client, job: { id: 1 } });
  job('job.event');
  await job.pending();
  await client.shutdown();
  expect(sentEvents()).toHaveLength(2);
  for (const event of sentEvents()) {
    expect(event.context).toMatchObject({ geo: { country: 'DE' }, parentEventId: 'default-parent', traceId: 'default-trace' });
  }
  expect(sentEvents().find((event) => event.action === 'job.event')?.tenant).toEqual({ id: 'default-tenant' });
});

it('3 an explicit parentEventId clear applies to events and carriers', async () => {
  const { client, events } = fixture();
  const capture = await captureRequest({ client }, {}, new Request('http://host', { method: 'POST' }), { asParent: true });
  capture.audit.set({ context: { parentEventId: undefined } });
  capture.audit('unparented');
  const carrier = await capture.audit.carrier();
  await capture.audit.pending();
  expect(events()[0]?.context?.parentEventId).toBeUndefined();
  expect(carrier.parentEventId).toBeUndefined();
  await client.shutdown();
});

it('3 the request event is never a child of an action, also without asParent', async () => {
  const { client, events } = fixture();
  const capture = await captureRequest({ client }, {}, new Request('http://host', { method: 'POST' }), {});
  const first = capture.audit('first.action');
  capture.audit.set({ context: { parentEventId: first } });
  capture.audit('second.action');
  capture.finish(() => ({ status: 200, path: '/' }));
  await capture.audit.pending();
  const request = events().find((event) => event.action === 'http.post');
  expect(events().find((event) => event.action === 'second.action')?.context?.parentEventId).toBe(first);
  expect(request?.context?.parentEventId).toBeUndefined();
  await client.shutdown();
});

it('3 asParent pins the operation id at the start for the request and its events', async () => {
  const { client, events } = fixture();
  let answer = 'op-at-start';
  const capture = await captureRequest({ client, operationId: () => answer }, {}, new Request('http://host', { method: 'POST' }), { asParent: true });
  answer = 'op-later';
  capture.audit('child');
  capture.finish(() => ({ status: 200, path: '/' }));
  await capture.audit.pending();
  expect(events().map((event) => event.context?.operationId)).toEqual(['op-at-start', 'op-at-start']);
  await client.shutdown();
});

it('5 the error summary keeps only identifier-like names and codes, never message text', () => {
  const leaky = Object.assign(new Error('card 4242 declined for ana@example.test'), {
    name: 'card 4242 declined for ana@example.test',
    code: 'card 4242 declined',
  });
  expect(summarizeError(leaky)).toEqual({ name: 'Error' });
  const aliased = Object.assign(new Error('E_TOKEN_abcdefghijklmnopqrstuvwxyz'), { code: 'E_TOKEN_abcdefghijklmnopqrstuvwxyz' });
  expect(summarizeError(aliased)).toEqual({ name: 'Error' });
  expect(summarizeError(Object.assign(new Error('x'), { name: 'PrismaClientKnownRequestError', code: 'P2002' }))).toEqual({
    name: 'PrismaClientKnownRequestError',
    code: 'P2002',
  });
  expect(summarizeError(Object.assign(new Error('x'), { code: 'x'.repeat(65) }))).toEqual({ name: 'Error' });
});

it('7 the catalogue is a frozen copy and refuses empty target lists', () => {
  const definitions = { 'room.closed': { targets: ['room'] as ['room'] } };
  const catalogue = defineActions(definitions);
  definitions['room.closed'].targets.push('hotel' as never);
  expect(catalogue.definitions['room.closed'].targets).toEqual(['room']);
  expect(Object.isFrozen(catalogue.definitions['room.closed'])).toBe(true);
  expect(Object.isFrozen(catalogue.definitions['room.closed'].targets)).toBe(true);
  // @ts-expect-error declared targets must name at least one type
  defineActions({ 'room.closed': { targets: [] } });
});

it('8 invalid geo from a resolver, set() or the event is dropped field by field with a warning', async () => {
  const { client, events, onWarning } = acknowledged();
  const audit = await createAudit({ client, geo: () => ({ country: 'portugal', city: 'Porto' }) }, {}, new Request('http://host'));
  audit('resolved');
  audit('own', { context: { geo: { country: 'DE', region: 'x'.repeat(200) } } });
  audit.set({ context: { geo: 'nowhere' as never } });
  audit('scoped');
  await audit.pending();
  await client.shutdown();
  const geo = Object.fromEntries(sentEvents().map((event) => [event.action, event.context?.geo]));
  expect(geo).toEqual({ resolved: { city: 'Porto' }, own: { country: 'DE' }, scoped: { city: 'Porto' } });
  expect(events()).toHaveLength(3);
  expect(onWarning.mock.calls.map(([warning]) => warning.field).sort()).toEqual(
    ['context.geo', 'context.geo.country', 'context.geo.country', 'context.geo.region'].sort(),
  );
});

// --- PR #433 final round ---

it('final 1 set() has one size budget for the whole scope and keeps the previous scope when it is exceeded', async () => {
  const onError = vi.fn();
  const { client, events } = acknowledged();
  const audit = await createAudit({ client, onError }, {}, new Request('http://host'));
  audit.set({ metadata: { a: 'x'.repeat(40 * 1024) } });
  // Each value alone is within the budget; together they are not.
  audit.set({ context: { b: 'y'.repeat(40 * 1024) }, tenant: { id: 'second-call' } });
  audit('after.budget');
  await audit.pending();
  await client.shutdown();
  const [event] = events();
  expect(String(event?.metadata?.a)).toHaveLength(40 * 1024);
  expect(event?.context?.b).toBeUndefined();
  expect(event?.tenant).toBeUndefined();
  expect(sentEvents().map((sent) => sent.action)).toEqual(['after.budget']);
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'capture_failed' }));
});

it('final 3 a typed event for an action with targets needs at least one target (compile time)', async () => {
  const { client } = fixture();
  const catalogue = defineActions({ 'room.moved': { targets: ['room', 'hotel'] } });
  const audit = typedAudit(await createAudit({ client }, {}, new Request('http://host')), catalogue, { validate: false });
  audit('room.moved', {
    targets: [
      { type: 'room', id: 1 },
      { type: 'hotel', id: 2 },
    ],
  });
  // @ts-expect-error an empty targets array is refused when the entry declares targets
  audit('room.moved', { targets: [] });
  await audit.pending();
  await client.shutdown();
});

it('final 4 geo presets warn geo_invalid when they drop a bad header value, but not for XX or T1', async () => {
  const { client, events, onWarning } = acknowledged();
  const requests: [string, Record<string, string>][] = [
    ['cloudflare', { 'cf-ipcountry': 'Portugal' }],
    ['cloudflare', { 'cf-ipcountry': 'XX' }],
    ['cloudflare', { 'cf-ipcountry': 'T1' }],
    ['vercel', { 'x-vercel-ip-country': 'ES', 'x-vercel-ip-city': '%E0%A4%A', 'x-vercel-ip-country-region': 'r'.repeat(129) }],
  ];
  for (const [geo, headers] of requests) {
    const audit = await createAudit({ client, geo: geo as 'cloudflare' }, {}, new Request('http://host', { headers }));
    audit(`geo.${geo}`);
    await audit.pending();
  }
  await client.shutdown();
  expect(events().map((event) => event.context?.geo)).toEqual([undefined, undefined, undefined, { country: 'ES' }]);
  expect(onWarning.mock.calls.map(([warning]) => warning)).toEqual([
    { code: 'geo_invalid', field: 'context.geo.country' },
    { code: 'geo_invalid', field: 'context.geo.region' },
    { code: 'geo_invalid', field: 'context.geo.city' },
  ]);
});

it('final 5 asParent keeps inherited resolvers and reads option getters lazily, never failing the request', async () => {
  const onError = vi.fn();
  const { client, events } = fixture();
  const options = Object.create({ tenant: () => ({ id: 'inherited-tenant' }) }) as Parameters<typeof captureRequest>[0];
  Object.assign(options, { client, onError });
  Object.defineProperty(options, 'actor', {
    get() {
      throw new Error('fixture');
    },
  });
  const capture = await captureRequest(options, {}, new Request('http://host', { method: 'POST' }), { asParent: true });
  capture.audit('child');
  capture.finish(() => ({ status: 200, path: '/' }));
  await capture.audit.pending();
  expect(events().map((event) => [event.action, event.tenant?.id])).toEqual([
    ['child', 'inherited-tenant'],
    ['http.post', 'inherited-tenant'],
  ]);
  await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'capture_resolver_failed' })));
  await client.shutdown();
});

it('final 6 an explicit context.geo undefined on an event clears the client default', async () => {
  acknowledged();
  const client = new Logbird({ endpoint: 'http://logbird.test', apiKey: 'fixture', defaults: { context: { geo: { country: 'DE' } } } });
  const audit = await createAudit({ client }, {}, new Request('http://host'));
  audit('cleared', { context: { geo: undefined } });
  audit('kept');
  await audit.pending();
  await client.shutdown();
  const geo = Object.fromEntries(sentEvents().map((event) => [event.action, event.context?.geo ?? null]));
  expect(geo).toEqual({ cleared: null, kept: { country: 'DE' } });
});

// --- PR #433 CodeRabbit round ---

it('cr 1 asParent bounds an operationId resolver that never settles and keeps one generated id for the tree', async () => {
  vi.useFakeTimers();
  try {
    const onError = vi.fn();
    const { client, events } = fixture();
    const operationId = () => new Promise<string>(() => undefined);
    const pending = captureRequest({ client, onError, operationId }, {}, new Request('http://host', { method: 'POST' }), { asParent: true });
    await vi.advanceTimersByTimeAsync(1000);
    const capture = await pending;
    capture.audit('child');
    capture.finish(() => ({ status: 200, path: '/' }));
    await capture.audit.pending();
    const ids = events().map((event) => event.context?.operationId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids[1]).toBe(ids[0]);
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'capture_resolver_failed' }));
    await client.shutdown();
  } finally {
    vi.useRealTimers();
  }
}, 2000);

it('cr 3 each event gets its own copies of scope values, so beforeSend cannot change the scope or another event', async () => {
  acknowledged();
  const client = new Logbird({
    endpoint: 'http://logbird.test',
    apiKey: 'fixture',
    beforeSend: (event) => {
      if (event.actor) event.actor.id = `user/${event.actor.id}`;
      const flow = event.metadata?.flow as { steps: string[] } | undefined;
      flow?.steps.push(event.action);
      const extra = event.context?.extra as { seen: number } | undefined;
      if (extra) extra.seen++;
      return event;
    },
  });
  const audit = await createAudit({ client }, {}, new Request('http://host'));
  audit.set({ actor: { id: '42' }, metadata: { flow: { steps: [] } }, context: { extra: { seen: 0 } } });
  audit('first');
  await audit.pending();
  await client.flush();
  audit('second');
  await audit.pending();
  const carrier = await audit.carrier();
  await client.shutdown();
  expect(sentEvents().map((event) => [event.actor?.id, event.metadata?.flow, event.context?.extra])).toEqual([
    ['user/42', { steps: ['first'] }, { seen: 1 }],
    ['user/42', { steps: ['second'] }, { seen: 1 }],
  ]);
  expect(carrier.actor).toEqual({ id: '42' });
});

it('cr 4 an empty optionalTargets list accepts no target types (compile time and in development)', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  const { client, onWarning } = acknowledged();
  const catalogue = defineActions({ 'session.started': { optionalTargets: [] } });
  const audit = typedAudit(await createAudit({ client }, {}, new Request('http://host')), catalogue);
  audit('session.started');
  // @ts-expect-error no target type is declared, so none is accepted
  audit('session.started', { targets: [{ type: 'room', id: 1 }] });
  await audit.pending();
  await client.shutdown();
  expect(onWarning).toHaveBeenCalledWith({ code: 'action_targets_unexpected', field: 'targets', action: 'session.started', unexpected: ['room'] });
});
