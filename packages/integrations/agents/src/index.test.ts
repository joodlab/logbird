import type { EventInput } from '@logbird/sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { AGENT_ACTIONS, agentAudit, type RunInput } from './index';
import { capture, GUEST_DESK, RATE, run } from './testing';

afterEach(() => {
  vi.unstubAllGlobals();
});
const POISON = 'POISON-4417';
const named = (events: EventInput[], action: string) => events.filter((event) => event.action === action);
const agentOf = (event: EventInput | undefined) => (event?.metadata as { agent: Record<string, unknown> } | undefined)?.agent ?? {};

it('records who asked, the agent, the model, the tool and each attempt in one operation', async () => {
  const { audit, events } = capture({ deployment: { commit: 'a'.repeat(40), release: 'rates-7' } });
  const live = audit.run({ ...run, runId: 'run-1', traceId: 'b'.repeat(32), requestId: 'req-1' });
  await live.tool({ name: 'rates.read', version: '1', effect: 'read', callId: 'call-1', records: [RATE] }).attempt(() => 'ok');
  live.finish({ outcome: 'success' });

  const all = await events();
  expect(all.map((event) => [event.action, event.outcome])).toEqual([
    [AGENT_ACTIONS.runStarted, 'unknown'],
    [AGENT_ACTIONS.toolAttempted, 'success'],
    [AGENT_ACTIONS.runFinished, 'success'],
  ]);
  for (const event of all) {
    expect(event.actor).toMatchObject({ type: 'user', id: 'user-maya', name: 'Maya Fictional' });
    expect(event.executor).toMatchObject({ type: 'agent', id: 'rate-assistant' });
    expect(event.tenant?.id).toBe('hotel-palm');
    expect(event.context).toMatchObject({ operationId: 'run-1', traceId: 'b'.repeat(32), requestId: 'req-1' });
    expect(event.attributes).toMatchObject({
      'metadata.agent.version': '3.2.0',
      'metadata.agent.model.id': 'example-large',
      'metadata.deployment.commit': 'a'.repeat(40),
      'metadata.deployment.release': 'rates-7',
    });
  }
  expect(all[0]?.context.parentEventId).toBe('');
  expect(all[1]?.context.parentEventId).toBe(all[0]?.id);
  expect(all[1]?.executor).toMatchObject({ jobId: 'call-1', attempt: 1 });
  expect(all[1]?.targets).toMatchObject([RATE]);
});

it('never records a prompt, reasoning, tool input or output, an error message, an email or a credential', async () => {
  const { audit, inputs } = capture();
  // What a host could pass by accident: whole framework objects with extra properties.
  const live = audit.run({
    ...run,
    requestedBy: { ...GUEST_DESK, email: `${POISON}@example.test`, token: POISON },
    request: { type: 'room_rates.update', records: [Object.assign({ price: POISON }, RATE)], prompt: POISON, messages: [{ content: POISON }] },
  } as unknown as RunInput);
  const failure = Object.assign(new Error(`declined ${POISON}`), { response: { body: POISON } });
  const call = live.tool({ name: 'rates.update', effect: 'write', records: [RATE], input: { apiKey: POISON } } as never);
  await expect(call.attempt(() => Promise.reject(failure))).rejects.toBe(failure);
  await expect(call.attempt(() => ({ body: POISON }))).resolves.toEqual({ body: POISON });
  await live.wrap({ name: 'notes.search', effect: 'read' }, async (query: string) => query)(POISON);
  live.finish({ outcome: 'success', reasoning: POISON, error: { name: 'Error', message: POISON } } as never);
  const all = await inputs();
  expect(all).toHaveLength(7);
  expect(JSON.stringify(all)).not.toContain('POISON');
});

it('leaves out text in fields meant for codes and names the fields', async () => {
  const { audit, inputs } = capture();
  const live = audit.run({ ...run, requestedBy: { type: 'user', id: 'u1', name: 'maya@example.test' }, request: { type: 'please change my rate' } });
  live.tool({ name: 'rates.update', effect: 'write', callId: 'c1' }).record({ outcome: 'failure', error: { code: 'card 4111 was refused' } });
  live.recordApproval({ approvalId: 'ask maya@example.test', decision: 'approved', by: GUEST_DESK });
  const [started, attempted, decided] = await inputs();
  expect(agentOf(decided).omitted).toBe('approval.id');
  expect(started?.actor).toEqual({ type: 'user', id: 'u1' });
  expect(agentOf(started).omitted).toBe('request.type,requestedBy.name');
  expect(agentOf(attempted).omitted).toContain('error.code');
  expect(JSON.stringify(await inputs())).not.toMatch(/please|4111|@example/);
});

it('keeps a request summary only with the option and consent, cut and redacted', async () => {
  const text = `Raise the rate, write to maya@example.test. ${'x'.repeat(600)}`;
  const request = { type: 'room_rates.update', summary: { text, consent: { policy: 'agent-notes-v1' } } };
  const off = capture();
  off.audit.run({ ...run, request });
  expect(agentOf((await off.inputs())[0]).request).toEqual({ type: 'room_rates.update' });

  const on = capture({ captureRequestSummary: true });
  on.audit.run({ ...run, request });
  on.audit.run({ ...run, request: { ...request, summary: { text } } } as never);
  const [kept, refused] = (await on.inputs()).map((event) => agentOf(event).request as Record<string, string>);
  expect(kept?.consentPolicy).toBe('agent-notes-v1');
  expect(kept?.summary).toMatch(/^Raise the rate, write to /);
  expect(kept?.summary).not.toContain('maya@');
  expect(kept?.summary?.length).toBeLessThanOrEqual(500);
  expect(refused).toEqual({ type: 'room_rates.update' });
});

it('counts retries of one call and records that a write started', async () => {
  const { audit, inputs } = capture({ errorEventId: () => 'c'.repeat(32) });
  const live = audit.run(run);
  const call = live.tool({ name: 'rates.update', effect: 'write', callId: 'call-1', approvalId: 'apr-1' });
  await expect(call.attempt(() => Promise.reject(Object.assign(new TypeError('no'), { code: 'ETIMEDOUT' })))).rejects.toThrow('no');
  await call.attempt(() => 1);
  // The same id through another handle is still the same call.
  await live.tool({ name: 'rates.update', effect: 'write', callId: 'call-1' }).attempt(() => 1);
  const all = await inputs();
  expect(named(all, AGENT_ACTIONS.toolStarted).map((event) => [event.outcome, event.executor?.attempt])).toEqual([
    ['unknown', 1],
    ['unknown', 2],
    ['unknown', 3],
  ]);
  const ends = named(all, AGENT_ACTIONS.toolAttempted);
  expect(ends.map((event) => [event.outcome, event.executor?.attempt])).toEqual([
    ['failure', 1],
    ['success', 2],
    ['success', 3],
  ]);
  expect(ends[0]?.metadata).toMatchObject({ error: { name: 'TypeError', code: 'ETIMEDOUT', eventId: 'c'.repeat(32) } });
});

it('records a decision under the person who made it, without an executor', async () => {
  const { audit, events } = capture();
  const live = audit.run(run);
  const approvalId = live.requestApproval({ tool: 'rates.update', records: [RATE], policy: { id: 'rate-change', version: '2' } });
  const at = new Date(Date.now() - 1000);
  live.recordApproval({ approvalId, decision: 'approved', by: { type: 'user', id: 'user-omar' }, tool: 'rates.update', records: [RATE], at });
  live.recordApproval({ approvalId: 'apr-2', decision: 'rejected', by: { type: 'user', id: 'user-omar' }, reasonCode: 'over_limit' });
  const [, requested, approved, rejected] = await events();
  expect(requested).toMatchObject({ outcome: 'unknown', actor: { id: 'user-maya' } });
  expect(approved).toMatchObject({ outcome: 'success', actor: { id: 'user-omar' }, executor: null, timestamp: at.toISOString() });
  expect(rejected).toMatchObject({ outcome: 'denied', attributes: { 'metadata.agent.approval.reasonCode': 'over_limit' } });
});

it('states a commit only when a system of record confirmed it', async () => {
  const { audit, inputs } = capture();
  const live = audit.run(run);
  const at = new Date('2026-12-01T10:00:00.000Z');
  live.output({
    record: RATE,
    state: 'committed',
    confirmation: { source: 'rates-db', at, eventId: 'evt-1' },
    version: 5,
    previousVersion: 4,
    changedFields: ['price'],
  });
  live.output({ record: RATE, state: 'committed' } as never);
  live.output({ record: RATE, state: 'committed', confirmation: { source: 'rates-db', at: new Date(Number.NaN) } });
  live.output({ record: RATE, state: 'proposed' });
  const [, confirmed, bare, undated, proposed] = await inputs();
  expect(confirmed).toMatchObject({
    outcome: 'success',
    changes: [{ field: 'price' }],
    metadata: { commit: { record: RATE, state: 'committed', at: at.toISOString(), version: '5', previousVersion: '4' } },
  });
  for (const event of [bare, undated]) {
    expect(event).toMatchObject({ outcome: 'unknown', metadata: { commit: { state: 'unknown' } } });
    expect(agentOf(event).omitted).toContain('output.confirmation');
  }
  expect(proposed).toMatchObject({ outcome: 'unknown' });
  expect(proposed?.metadata).not.toHaveProperty('commit');
});

it('keeps measured and estimated cost apart, and usage readable after the default redaction', async () => {
  const { audit, inputs } = capture();
  const cost = {
    measured: { amount: '0.0412', currency: 'USD', source: 'provider-invoice' },
    estimated: { amount: 1e-7, currency: 'USD', method: 'price-list-2026-12' },
  };
  audit.run(run).finish({ outcome: 'success', usage: { input: 1200, output: 80, cachedInput: 0 }, cost });
  audit.run(run).finish({ outcome: 'success', cost: { measured: { amount: 5, currency: 'USD' } } } as never);
  const [first, second] = named(await inputs(), AGENT_ACTIONS.runFinished).map(agentOf);
  expect(first).toMatchObject({
    usage: { input: 1200, output: 80, cachedInput: 0 },
    cost: { measured: cost.measured, estimated: { amount: '0.000000100000', currency: 'USD', method: 'price-list-2026-12' } },
  });
  expect(second?.cost).toEqual({});
  expect(second?.omitted).toContain('cost.measured');
});

it('continues a run in another process from its carrier', async () => {
  const { audit, inputs } = capture();
  const carrier = JSON.parse(JSON.stringify(audit.run(run).carrier()));
  await audit
    .resume(carrier)
    .tool({ name: 'rates.update', effect: 'read', callId: 'call-1', previousAttempts: 2 })
    .attempt(() => 1);
  const [started, attempted] = await inputs();
  expect(attempted?.context).toMatchObject({ operationId: started?.context?.operationId, parentEventId: started?.id });
  expect(attempted?.executor?.attempt).toBe(3);
  for (const bad of [null, {}, { ...carrier, v: 2 }, { ...carrier, startedEventId: '' }]) expect(() => audit.resume(bad)).toThrow(TypeError);
});

it('never lets recording change a tool result', async () => {
  const onError = vi.fn();
  const client = {
    track: () => {
      throw new Error('broken');
    },
  };
  const audit = agentAudit({
    client: client as never,
    agent: { id: 'a', version: '1' },
    onError,
    errorEventId: () => {
      throw new Error('tracker down');
    },
  });
  const live = audit.run(run);
  const failure = new Error('tool failed');
  await expect(
    live.tool({ name: 't', effect: 'write' }).attempt(() => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  const wrapped = live.wrap(
    { name: 't', effect: 'read' },
    (a: number) => a + 1,
    () => {
      throw new Error('describe');
    },
  );
  await expect(wrapped(1)).resolves.toBe(2);
  expect(onError).toHaveBeenCalled();
  expect(() => agentAudit({ client: client as never, agent: { id: 'has space', version: '1' } })).toThrow(TypeError);
});
