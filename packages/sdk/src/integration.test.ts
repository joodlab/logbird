import { afterEach, expect, it, vi } from 'vitest';
import { Logbird } from './index';
import { createAudit, jobAudit, shutdown } from './integration';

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
it('shutdown starts immediately and waits for pending resolutions within its budget', async () => {
  const { client, track } = fixture();
  let finish!: (actor: { id: string }) => void;
  const options = {
    client,
    actor: () =>
      new Promise<{ id: string }>((resolve) => {
        finish = resolve;
      }),
  };
  const close = vi.spyOn(client, 'shutdown');
  const audit = await createAudit(options, {}, new Request('http://host'));
  audit('pending');
  const closing = shutdown(options);
  await Promise.resolve();
  expect(close).toHaveBeenCalledOnce();
  finish({ id: 'late' });
  await closing;
  expect(track).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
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
