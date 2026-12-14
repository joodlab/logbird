import { getEventListeners } from 'node:events';
import { getCaptureQueue } from './capture-queue';
import { afterEach, expect, it, vi } from 'vitest';
import { Logbird } from './index';
import { captureRequest, createAudit, jobAudit, shutdown } from './integration';

afterEach(() => vi.useRealTimers());
function fixture() {
  const client = new Logbird({ enabled: false });
  const track = vi.spyOn(client, 'track');
  return { client, track };
}

it('replaces exceptions thrown by carrier serialization with a stable error', async () => {
  const { client } = fixture();
  const actor = () => ({
    id: 'fixture',
    toJSON() {
      throw new Error('fixture-private-value', { cause: 'fixture-private-value' });
    },
  });
  const audit = await createAudit({ client, actor }, {}, new Request('http://host'));
  const carrier = audit.carrier();
  await expect(carrier).rejects.toMatchObject({ code: 'capture_failed', message: 'Logbird capture failed' });
  await expect(carrier).rejects.not.toHaveProperty('cause');
  await client.shutdown();
});
it('resolves per call, skips explicit overrides and stamps id/time before async work', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-05T10:00:00Z'));
  const { client, track } = fixture();
  const host: { user?: string } = {};
  const actor = vi.fn(async () => ({ id: host.user }));
  const audit = await createAudit({ client, actor }, host, new Request('http://host'));
  expect(actor).not.toHaveBeenCalled();
  host.user = 'late-user';
  const id = audit('updated');
  vi.setSystemTime(new Date('2026-11-05T11:00:00Z'));
  await audit.pending();
  expect(track.mock.calls[0]?.[0]).toMatchObject({ id, occurredAt: '2026-11-05T10:00:00.000Z', actor: { id: 'late-user' } });
  audit('override', { actor: undefined });
  await audit.pending();
  expect(actor).toHaveBeenCalledTimes(1);
  host.user = 'second-user';
  audit('again');
  await audit.pending();
  expect(track.mock.calls[2]?.[0].actor?.id).toBe('second-user');
});
it('isolates failed resolvers and skips every explicitly overridden field', async () => {
  const { client, track } = fixture();
  const fail = vi.fn(() => {
    throw new Error('resolver');
  });
  const onError = vi.fn();
  const audit = await createAudit(
    { client, actor: fail, tenant: () => ({ id: 'tenant' }), executor: fail, ip: fail, onError },
    {},
    new Request('http://host'),
  );
  audit('partial', { actor: undefined, executor: { id: 'override' }, context: { ip: undefined } });
  await audit.pending();
  expect(fail).not.toHaveBeenCalled();
  audit('failure');
  await audit.pending();
  expect(track.mock.calls[1]?.[0]).toMatchObject({ action: 'failure', tenant: { id: 'tenant' } });
  expect(track.mock.calls[1]?.[0].actor).toBeUndefined();
  expect(onError).toHaveBeenCalledTimes(3);
});
it('round trips JSON carriers through workers and nested jobs', async () => {
  const { client, track } = fixture();
  const audit = await createAudit(
    { client, actor: () => ({ id: 'user' }), requestId: () => 'host-id', operationId: () => 'host-operation' },
    {},
    new Request('http://host'),
  );
  const parentEventId = audit('api');
  const carrier = JSON.parse(JSON.stringify(await audit.carrier({ parentEventId })));
  const job = jobAudit({ client, job: { id: 42, name: 'send', queueName: 'mail', attemptsMade: 2 }, carrier });
  const id = job('job');
  await job.pending();
  expect(track.mock.calls[1]?.[0]).toMatchObject({
    id,
    actor: { id: 'user' },
    executor: { type: 'worker', id: 'mail', jobId: '42', attempt: 3 },
    context: { parentEventId, operationId: 'host-operation', requestId: 'host-id' },
  });
  expect(await job.carrier({ parentEventId: id })).toMatchObject({ parentEventId: id, operationId: 'host-operation', actor: { id: 'user' } });
});
it('omits jobId instead of sending "undefined" for jobs without an id', async () => {
  const { client, track } = fixture();
  const job = jobAudit({ client, job: { name: 'sweep', queueName: 'health' } });
  job('health.sweep.completed');
  await job.pending();
  expect(track.mock.calls[0]?.[0].executor).toEqual({ type: 'worker', id: 'health', name: 'sweep', jobId: undefined, attempt: 1 });
  expect(track.mock.calls[0]?.[0].actor).toEqual({ type: 'system', id: 'scheduler' });
});
it('preserves impersonation attribution through serialized carriers, retries and nested jobs', async () => {
  const { client, track } = fixture();
  const host: { supportId?: string } = {};
  const audit = await createAudit(
    {
      client,
      actor: () => ({ type: 'user', id: 'customer-user' }),
      impersonator: () => (host.supportId ? { id: host.supportId, name: 'QA Support' } : undefined),
      tenant: () => ({ id: 'qa-business', name: 'QA Hotels' }),
      operationId: () => 'support-operation',
    },
    host,
    new Request('http://host'),
  );
  host.supportId = 'support-user';
  const parentEventId = audit('export.requested');
  const carrier = JSON.parse(JSON.stringify(await audit.carrier({ parentEventId })));
  const job = jobAudit({ client, carrier, job: { id: 'export-42', queueName: 'crm', attemptsMade: 1 } });
  const childId = job('export.generated');
  await Promise.all([audit.pending(), job.pending()]);
  const attribution = {
    actor: { type: 'user', id: 'customer-user' },
    impersonator: { id: 'support-user', name: 'QA Support' },
    tenant: { id: 'qa-business', name: 'QA Hotels' },
    context: { operationId: 'support-operation' },
  };
  expect(track.mock.calls[0]?.[0]).toMatchObject(attribution);
  expect(track.mock.calls[1]?.[0]).toMatchObject({
    ...attribution,
    executor: { type: 'worker', id: 'crm', jobId: 'export-42', attempt: 2 },
    context: { operationId: 'support-operation', parentEventId },
  });
  expect(await job.carrier({ parentEventId: childId })).toMatchObject({
    actor: attribution.actor,
    impersonator: attribution.impersonator,
    tenant: attribution.tenant,
    operationId: 'support-operation',
    parentEventId: childId,
  });
});
it('allows an explicit carrier impersonator override or omission', async () => {
  const { client } = fixture();
  const audit = await createAudit({ client, impersonator: () => ({ id: 'support' }) }, {}, new Request('http://host'));
  expect(await audit.carrier({ impersonator: { id: 'other-support' } })).toMatchObject({ impersonator: { id: 'other-support' } });
  expect(await audit.carrier({ impersonator: undefined })).not.toHaveProperty('impersonator');
});
it('disabled shutdown releases pending captures without waiting for a resolver', async () => {
  const client = new Logbird({ enabled: false, shutdownTimeoutMs: 0 });
  const track = vi.spyOn(client, 'track');
  let finish!: (actor: { id: string }) => void;
  const options = {
    client,
    actor: () =>
      new Promise<{ id: string }>((resolve) => {
        finish = resolve;
      }),
  };
  const audit = await createAudit(options, {}, new Request('http://host'));
  audit('pending');
  await shutdown(options);
  await audit.pending();
  finish({ id: 'late' });
  await Promise.resolve();
  expect(track).not.toHaveBeenCalled();
  expect(client.droppedByReason).toEqual({});
});

it('disabled shutdown stops pending() waiting for a carrier whose resolver never settles', async () => {
  const client = new Logbird({ enabled: false, shutdownTimeoutMs: 0 });
  const options = { client, actor: () => new Promise<{ id: string }>(() => undefined) };
  const audit = await createAudit(options, {}, new Request('http://host'));
  const before = audit.carrier();
  await shutdown(options);
  await audit.pending();
  const after = audit.carrier();
  await audit.pending();
  // The carriers themselves still belong to the caller's resolver.
  const settled = vi.fn();
  void Promise.race([before, after]).then(settled, settled);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settled).not.toHaveBeenCalled();
});

it('removes shutdown listeners as disabled carriers finish', async () => {
  const { client } = fixture();
  const release = getCaptureQueue(client).released;
  if (!release) throw new Error('Missing disabled shutdown signal');
  const audit = await createAudit({ client }, {}, new Request('http://host'));
  for (let i = 0; i < 20; i++) await audit.carrier();
  await audit.pending();
  expect(getEventListeners(release, 'abort')).toHaveLength(0);
  await client.shutdown();
});

it('still waits for a pending carrier before an enabled client shuts down', async () => {
  const client = new Logbird({ endpoint: 'http://unused', apiKey: 'fake' });
  expect(getCaptureQueue(client).released).toBeUndefined();
  let finish!: (actor: { id: string }) => void;
  const audit = await createAudit(
    {
      client,
      actor: () =>
        new Promise<{ id: string }>((resolve) => {
          finish = resolve;
        }),
    },
    {},
    new Request('http://host'),
  );
  const carrier = audit.carrier();
  const done = vi.fn();
  const pending = audit.pending().then(done);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(done).not.toHaveBeenCalled();
  finish({ id: 'late' });
  await pending;
  await expect(carrier).resolves.toMatchObject({ actor: { id: 'late' } });
  await client.shutdown();
});

it('keeps the shutdown error when reading the error handler fails', async () => {
  const { client } = fixture();
  const failure = new Error('shutdown failed');
  vi.spyOn(client, 'shutdown').mockRejectedValue(failure);
  await expect(
    shutdown({
      client,
      get onError(): never {
        throw new Error('unreadable');
      },
    }),
  ).rejects.toBe(failure);
});

it('registers against a client created by a separate instance of the SDK module', async () => {
  const { client, track } = fixture();
  vi.resetModules();
  const separate = await import('./integration');
  const audit = await separate.createAudit({ client }, {}, new Request('http://host'));
  const id = audit('separate');
  await audit.pending();
  expect(track).toHaveBeenCalledWith(expect.objectContaining({ id }), { preserveId: true });
});

it('preserves inherited and getter-backed ids without reading them twice', async () => {
  const { client, track } = fixture();
  const audit = await createAudit({ client }, {}, new Request('http://host'));
  const valid = vi.fn(() => 'stable');
  const getter = Object.defineProperty({}, 'id', { enumerable: true, get: valid });
  expect(audit('getter', getter)).toBe('stable');
  expect(audit('inherited', Object.create({ id: 'inherited' }))).toBe('inherited');
  await audit.pending();
  expect(valid).toHaveBeenCalledOnce();
  expect(track.mock.calls.map(([event]) => event.id)).toEqual(['stable', 'inherited']);
});

it('bounds resolver diagnostic callbacks even while completed captures free their slots', async () => {
  const { client } = fixture();
  const onError = vi.fn(() => new Promise<void>(() => undefined));
  const audit = await createAudit(
    {
      client,
      onError,
      actor: () => {
        throw new Error('fixture');
      },
    },
    {},
    new Request('http://host'),
  );
  for (let index = 0; index < 1025; index++) {
    audit('fixture');
    await audit.pending();
  }
  expect(onError).toHaveBeenCalledTimes(1024);
  expect(client.skippedNotifications).toBe(1);
});
it('ignores inbound correlation headers unless the application opts in to each (#321)', async () => {
  const { client, track } = fixture();
  const uuidv7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const headers = { 'x-request-id': 'req_from_client', 'x-logbird-operation': 'op_from_client' };
  for (const [options, request, operation] of [
    [{}, false, false],
    [{ useRequestIdHeader: true }, true, false],
    [{ useOperationHeader: true }, false, true],
    [{ useRequestIdHeader: true, useOperationHeader: true }, true, true],
    // Only `true` opts in: strings wired from an environment variable fail closed.
    [{ useRequestIdHeader: 'false', useOperationHeader: 'true' } as never, false, false],
    [{ useRequestIdHeader: 1, useOperationHeader: 1 } as never, false, false],
  ] as const) {
    const audit = await createAudit({ client, ...(options as object) }, {}, new Request('http://host', { headers }));
    audit('headers');
    await audit.pending();
    const context = track.mock.lastCall?.[0].context;
    if (request) expect(context?.requestId).toBe('req_from_client');
    else expect(context?.requestId).toMatch(uuidv7);
    if (operation) expect(context?.operationId).toBe('op_from_client');
    else expect(context?.operationId).toMatch(uuidv7);
  }
});
it('takes the trace id from a well-formed traceparent only', async () => {
  const { client, track } = fixture();
  const trace = '4bf92f3577b34da6a3ce929d0e0e4736';
  for (const [traceparent, expected] of [
    [`00-${trace}-00f067aa0ba902b7-01`, trace],
    [`ff-${trace}-00f067aa0ba902b7-01`, undefined],
    [`00-${'0'.repeat(32)}-00f067aa0ba902b7-01`, undefined],
    [`00-${trace}-${'0'.repeat(16)}-01`, undefined],
    [`00-${trace.toUpperCase()}-00f067aa0ba902b7-01`, undefined],
    ['not-a-traceparent', undefined],
    // A higher version may carry extra fields after the flags (#351); version 00 may not.
    [`01-${trace}-00f067aa0ba902b7-01-extra`, trace],
    [`01-${trace}-00f067aa0ba902b7-01`, trace],
    [`00-${trace}-00f067aa0ba902b7-01-extra`, undefined],
    [`01-${trace}-00f067aa0ba902b7-01extra`, undefined],
    [`ff-${trace}-00f067aa0ba902b7-01-extra`, undefined],
    [`01-${'0'.repeat(32)}-00f067aa0ba902b7-01-extra`, undefined],
  ] as const) {
    const audit = await createAudit({ client }, {}, new Request('http://host', { headers: { traceparent } }));
    audit('trace');
    await audit.pending();
    expect(track.mock.lastCall?.[0].context?.traceId).toBe(expected);
  }
});
it('uses a correlation header whole or not at all: 256 characters are kept, 257 fall back to a generated id (#206)', async () => {
  const { client, track } = fixture();
  const uuidv7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const keptRequest = 'r'.repeat(256);
  const keptOperation = 'o'.repeat(256);
  const kept = await createAudit(
    { client, useRequestIdHeader: true, useOperationHeader: true },
    {},
    new Request('http://host', { headers: { 'x-request-id': keptRequest, 'x-logbird-operation': keptOperation } }),
  );
  kept('kept');
  await kept.pending();
  expect(track.mock.calls[0]?.[0].context).toMatchObject({ requestId: keptRequest, operationId: keptOperation });
  // Distinct over-long values per header, each checked on its own (a swap or a partial fix would fail).
  for (const [request, operation] of [
    ['q'.repeat(257), 'p'.repeat(257)],
    [`${'a'.repeat(256)}-request-tail`, `${'b'.repeat(256)}-operation-tail`],
  ] as const) {
    const audit = await createAudit(
      { client, useRequestIdHeader: true, useOperationHeader: true },
      {},
      new Request('http://host', { headers: { 'x-request-id': request, 'x-logbird-operation': operation } }),
    );
    audit('overlong');
    await audit.pending();
    const context = track.mock.lastCall?.[0].context;
    expect(context?.requestId).toMatch(uuidv7);
    expect(context?.operationId).toMatch(uuidv7);
    expect(context?.requestId).not.toBe(context?.operationId);
  }
});

// --- #399 the size check before the resolvers, and option getters that throw ---

const MIB = 1024 * 1024;
const throwingGetter = <T extends object>(target: T, key: string): T =>
  Object.defineProperty(target, key, {
    enumerable: true,
    get() {
      throw new Error('fixture-option-getter');
    },
  });

it('refuses an action two characters under 1 MiB before running a resolver (#399)', async () => {
  const client = new Logbird({ endpoint: 'http://unused', apiKey: 'fake' });
  const actor = vi.fn();
  const onError = vi.fn();
  const audit = await createAudit({ client, actor, onError }, {}, new Request('http://host'));
  audit('a'.repeat(MIB - 2));
  await audit.pending();
  expect(actor).not.toHaveBeenCalled();
  expect(client.droppedByReason).toEqual({ input_too_large: 1 });
  await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
  expect(onError.mock.calls[0]?.[0]).toMatchObject({ code: 'input_too_large' });
  await client.shutdown();
});

it('runs the resolvers exactly when the event is not refused as input_too_large, at every size around the limit (#399)', async () => {
  const client = new Logbird({ endpoint: 'http://unused', apiKey: 'fake' });
  const actor = vi.fn();
  const audit = await createAudit({ client, actor, tenant: () => undefined }, {}, new Request('http://host'));
  let refused = 0;
  // The envelope (ids, executor, occurredAt) is well under 400 bytes, so the limit falls inside this range.
  for (let length = MIB - 400; length < MIB; length += 3) {
    audit('a'.repeat(length), { metadata: { note: 'fixture' } });
    await audit.pending();
    const now = client.droppedByReason.input_too_large ?? 0;
    // Either the size check refused it and no resolver ran, or the resolvers ran and nothing later called it too large
    // an input (at this size `track` drops it as `too_large`, the 256 KiB event limit).
    expect(actor.mock.calls.length, `action of ${length} characters`).toBe(now === refused ? 1 : 0);
    actor.mockClear();
    refused = now;
  }
  expect(refused).toBeGreaterThan(0);
  expect(client.droppedByReason.too_large).toBeGreaterThan(0);
  await client.shutdown();
});

it('still resolves and records an ordinary event next to a large one', async () => {
  const { client, track } = fixture();
  const actor = vi.fn(() => ({ id: 'user' }));
  const executor = vi.fn(() => ({ type: 'api', id: 'resolved' }));
  const audit = await createAudit({ client, actor, executor, geo: () => ({ country: 'TN' }) }, {}, new Request('http://host'));
  audit('ordinary', { metadata: { note: 'b'.repeat(200 * 1024) }, context: { ip: '203.0.113.7' } });
  await audit.pending();
  expect(track.mock.calls[0]?.[0]).toMatchObject({
    action: 'ordinary',
    actor: { id: 'user' },
    executor: { type: 'api', id: 'resolved' },
    context: { ip: '203.0.113.7', geo: { country: 'TN' } },
  });
});

it('a throwing client getter never rejects captureRequest: the audit answers and records nothing (#399)', async () => {
  const onError = vi.fn();
  const actor = vi.fn();
  const options = throwingGetter({ actor, onError } as unknown as Parameters<typeof captureRequest>[0], 'client');
  const request = new Request('http://host', { method: 'POST' });
  const { audit, finish } = await captureRequest(options, {}, request, { asParent: true });
  expect(audit('fixture.audit')).toMatch(/^[0-9a-f-]{36}$/);
  audit.set({ tenant: { id: 'tenant' } });
  await audit.pending();
  expect(await audit.carrier()).toMatchObject({ tenant: { id: 'tenant' }, operationId: expect.any(String) });
  expect(() => finish(() => ({ path: '/', status: 200 }))).not.toThrow();
  expect(actor).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(onError).toHaveBeenCalled());
  for (const [error] of onError.mock.calls) {
    expect(error).toMatchObject({ code: 'capture_failed' });
    expect(JSON.stringify(error)).not.toContain('fixture-option-getter');
  }
});

it('a throwing header option getter fails closed and never rejects captureRequest (#399)', async () => {
  const uuidv7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const headers = { 'x-request-id': 'req_from_client', 'x-logbird-operation': 'op_from_client' };
  for (const [broken, working, kept] of [
    ['useOperationHeader', 'useRequestIdHeader', 'requestId'],
    ['useRequestIdHeader', 'useOperationHeader', 'operationId'],
  ] as const) {
    const { client, track } = fixture();
    const onError = vi.fn();
    const options = throwingGetter({ client, onError, [working]: true }, broken);
    const { audit, finish } = await captureRequest(options, {}, new Request('http://host', { method: 'POST', headers }), {});
    audit('fixture.audit');
    finish(() => ({ path: '/', status: 200 }));
    await audit.pending();
    expect(track).toHaveBeenCalledTimes(2);
    const context = track.mock.calls[0]?.[0].context;
    expect(context?.[kept]).toBe(kept === 'requestId' ? 'req_from_client' : 'op_from_client');
    expect(context?.[kept === 'requestId' ? 'operationId' : 'requestId']).toMatch(uuidv7);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ code: 'capture_failed' });
  }
});

it('a throwing onError getter never rejects captureRequest or a later capture failure (#399)', async () => {
  const { client, track } = fixture();
  const options = { client, actor: () => Promise.reject(new Error('fixture-resolver')) };
  for (const key of ['onError', 'useOperationHeader', 'useRequestIdHeader', 'geo']) throwingGetter(options, key);
  const autoTrack = throwingGetter({}, 'methods');
  const { audit, finish } = await captureRequest(options, {}, new Request('http://host', { method: 'POST' }), autoTrack);
  audit('fixture.audit');
  expect(() => audit.set({ metadata: { count: 1n } as never })).not.toThrow();
  expect(() => finish(() => ({ path: '/', status: 200 }))).not.toThrow();
  await audit.pending();
  expect(track).toHaveBeenCalledOnce();
  expect(track.mock.calls[0]?.[0]).toMatchObject({ action: 'fixture.audit' });
});
