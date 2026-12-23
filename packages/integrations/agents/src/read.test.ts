import type { AuditEvent } from '@logbird/sdk/read';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentRun, ApprovalDecision, ToolSpec } from './index';
import { type AgentRunSummary, summarizeRuns } from './read';
import { capture, RATE, run } from './testing';

afterEach(() => {
  vi.unstubAllGlobals();
});
const MANAGER = { type: 'user', id: 'user-omar', name: 'Omar Fictional' };
const codes = (summary: AgentRunSummary | undefined) => summary?.uncertainty.map((item) => item.code);
async function summarize(act: (live: AgentRun) => unknown): Promise<{ summary: AgentRunSummary | undefined; events: AuditEvent[] }> {
  const { audit, events } = capture();
  await act(audit.run({ ...run, runId: 'run-1' }));
  const all = await events();
  // Order must come from the events, not from how they were returned.
  return { summary: summarizeRuns([...all].reverse())[0], events: all };
}
const approve = (extra: Partial<ApprovalDecision> = {}): ApprovalDecision => ({
  approvalId: 'apr-1',
  decision: 'approved',
  by: MANAGER,
  tool: 'rates.update',
  records: [RATE],
  at: new Date(Date.now() - 5000),
  ...extra,
});
const write = (live: AgentRun, extra: Partial<ToolSpec> = {}) =>
  live.tool({ name: 'rates.update', effect: 'write', callId: 'call-1', approvalId: 'apr-1', records: [RATE], ...extra });

it('summarizes an approved run with a retry and a confirmed commit, and nothing is left open', async () => {
  const at = new Date();
  const { summary, events } = await summarize(async (live) => {
    live.requestApproval({ approvalId: 'apr-1', tool: 'rates.update', records: [RATE], policy: { id: 'rate-change' } });
    live.recordApproval(approve());
    const call = write(live);
    await call.attempt(() => Promise.reject(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }))).catch(() => undefined);
    await call.attempt(() => 'ok');
    live.output({ record: RATE, state: 'committed', callId: 'call-1', changedFields: ['price'], confirmation: { source: 'rates-db', at } });
    live.finish({ outcome: 'success', cost: { measured: { amount: '0.04', currency: 'USD', source: 'invoice' } } });
  });
  expect(summary).toMatchObject({
    runId: 'run-1',
    agent: { id: 'rate-assistant', version: '3.2.0' },
    model: { provider: 'example-ai', id: 'example-large', version: '2026-10' },
    requestedBy: { id: 'user-maya' },
    request: { type: 'room_rates.update', records: [RATE], summary: null },
    outcome: 'success',
    cost: { measured: { amount: '0.04', currency: 'USD', origin: 'invoice' }, estimated: null },
    approvals: [{ id: 'apr-1', policy: 'rate-change', decisions: [{ decision: 'approved', by: { id: 'user-omar' } }] }],
    toolCalls: [
      {
        tool: 'rates.update',
        retries: 1,
        approval: { status: 'approved' },
        attempts: [
          { attempt: 1, outcome: 'failure', error: { code: 'ETIMEDOUT' } },
          { attempt: 2, outcome: 'success', error: null },
        ],
      },
    ],
    outputs: [{ record: RATE, state: 'committed', confirmedBy: 'rates-db', confirmedAt: at.toISOString(), changedFields: ['price'] }],
    uncertainty: [],
  });
  expect([...(summary?.eventIds ?? [])].sort()).toEqual(events.map((event) => event.id).sort());
});

it('does not read approval or a commit out of a successful attempt', async () => {
  const { summary } = await summarize((live) => write(live, { approvalId: undefined }).attempt(() => 'ok'));
  expect(summary?.toolCalls[0]?.approval.status).toBe('not_referenced');
  expect(summary?.outputs).toEqual([]);
  expect(codes(summary)).toEqual(['run_unfinished', 'approval_not_referenced', 'commit_unconfirmed', 'cost_not_measured']);
});

it.each<[string, (live: AgentRun) => void]>([
  ['not_found', () => undefined],
  ['rejected', (live) => live.recordApproval(approve({ decision: 'rejected' }))],
  ['expired', (live) => live.recordApproval(approve({ decision: 'expired' }))],
  ['not_covered', (live) => live.recordApproval(approve({ records: [{ type: 'room_rate', id: 'rate-999' }] }))],
  ['not_covered', (live) => live.recordApproval(approve({ tool: 'rates.delete' }))],
  ['decided_after', (live) => live.recordApproval(approve({ at: new Date(Date.now() + 5000) }))],
  ['unclear', (live) => live.recordApproval(approve({ records: undefined }))],
  [
    'conflicting',
    (live) => {
      live.recordApproval(approve());
      live.recordApproval(approve({ decision: 'cancelled' }));
    },
  ],
])('says an approval is %s when the events show that', async (status, decide) => {
  const { summary } = await summarize(async (live) => {
    decide(live);
    await write(live).attempt(() => 'ok');
  });
  expect(summary?.toolCalls[0]?.approval.status).toBe(status);
  const found = summary?.uncertainty.find((item) => item.code === `approval_${status}`);
  expect(found?.eventIds.length).toBeGreaterThan(0);
});

it('reports a denied call that never ran, with no doubt about a commit', async () => {
  const { summary } = await summarize((live) => {
    live.recordApproval(approve({ decision: 'rejected' }));
    write(live).deny({ policy: { id: 'rate-change' }, reasonCode: 'approval_rejected' });
    live.finish({ outcome: 'denied' });
  });
  expect(summary?.toolCalls[0]).toMatchObject({
    attempts: [],
    retries: 0,
    approval: { status: 'rejected' },
    denial: { policy: 'rate-change', reasonCode: 'approval_rejected' },
  });
  expect(codes(summary)).toEqual(['cost_not_measured']);
});

it('says what is missing when a write has no recorded end or the run has no start', async () => {
  const { events } = await summarize((live) => {
    live.recordApproval(approve({ by: { type: 'agent', id: 'rate-assistant' } }));
    return write(live).attempt(() => 'ok');
  });
  const [cut] = summarizeRuns(events.filter((event) => !/run\.started|tool\.attempted/.test(event.action)));
  expect(cut).toMatchObject({ requestedBy: null, request: null, outcome: null, toolCalls: [{ attempts: [{ outcome: 'no_result' }] }] });
  expect(codes(cut)).toEqual(
    expect.arrayContaining(['run_start_missing', 'run_unfinished', 'tool_result_missing', 'commit_unconfirmed', 'approver_is_agent']),
  );
});

it('ignores events of other producers and a commit claim without its confirmation', async () => {
  const { events } = await summarize((live) =>
    live.output({ record: RATE, state: 'committed', confirmation: { source: 'rates-db', at: new Date() } }),
  );
  const output = events[1] as AuditEvent;
  const { 'metadata.agent.output.confirmedBy': _gone, ...attributes } = output.attributes;
  expect(summarizeRuns([{ ...output, attributes }])[0]?.outputs[0]?.state).toBe('unknown');
  expect(summarizeRuns([{ ...output, attributes: { 'metadata.agent.runId': 'run-1' } }])).toEqual([]);
});
