import { beforeEach, describe, expect, it, vi } from 'vitest';
import { booking, change, commit, evidenceOf, type FixtureEvent } from './fixtures';
import { type CurrentRecord, executeRecovery, planRecovery, type PlanRequest, type RecoveryHost } from './recovery';
import type { Value } from './values';

const number = (value: number): Value => ({ kind: 'number', text: String(value) });
const string = (text: string): Value => ({ kind: 'string', text });
// Version 2 is the mistake; version 3 changes another field.
const history = [
  commit(1, [change('total', undefined, 540), change('note', undefined, 'late arrival')]),
  commit(2, [change('total', 540, 54)]),
  commit(3, [change('note', 'late arrival', 'paid')]),
];
const current: CurrentRecord = { version: '3', fields: { total: number(54), note: string('paid') } };
const plan = (events: FixtureEvent[] = history, over: Partial<PlanRequest> = {}) =>
  planRecovery({ evidence: evidenceOf(events), record: booking, reverses: ['2'], restoreTo: { version: '1' }, current, ...over });

describe('planRecovery', () => {
  it('restores only the fields the reversed version changed, with evidence', () => {
    expect(plan()).toMatchObject({
      expectedVersion: '3',
      restoreVersion: '1',
      steps: [{ field: 'total', from: number(54), to: number(540), evidence: [{ eventId: 'evt_1' }] }],
      blocked: [],
      conflicts: [],
    });
  });

  it('blocks a field whose earlier value was hidden or is unknown', () => {
    const hidden = [commit(1, [change('total', undefined, '[redacted]')]), commit(2, [change('total', '[redacted]', 54)])];
    expect(plan(hidden, { current: { ...current, version: '2' } })).toMatchObject({
      steps: [],
      blocked: [{ field: 'total', because: { status: 'hidden' } }],
    });
  });

  it('raises every later, unplaced or unexplained change of a field it would overwrite', () => {
    const later = [...history.slice(0, 2), commit(3, [change('total', 54, 60)]), { id: 'maybe', changes: [change('total', 60, 61)] }];
    expect(plan(later).conflicts.map(({ id }) => id)).toEqual([
      'later_change:3:total',
      'store_differs_from_history:total',
      'unplaced_change:maybe:total',
    ]);
  });

  it('raises a concurrent version of the field that the store version was not built on', () => {
    const rival = { ...commit(2, [change('total', 540, 500)]), id: 'evt_rival', fact: { version: '2b', previousVersion: '1' } };
    expect(plan([...history, rival]).conflicts.map(({ id }) => id)).toEqual(['later_change:2b:total']);
  });

  it('raises a store version the history does not lead to', () => {
    expect(plan(history, { current: { ...current, version: '9' } }).conflicts).toMatchObject([{ kind: 'history_not_linked', version: '9' }]);
  });

  it('refuses versions that no commit states or that lie outside the span', () => {
    expect(() => plan(history, { reverses: ['7'] })).toThrow(RangeError);
    expect(() => plan(history, { reverses: ['1'] })).toThrow(RangeError);
    expect(() => plan(history, { reverses: [] })).toThrow(TypeError);
  });
});

describe('executeRecovery', () => {
  let store: CurrentRecord;
  let host: { [K in keyof RecoveryHost<string, string>]: ReturnType<typeof vi.fn<RecoveryHost<string, string>[K]>> };
  beforeEach(() => {
    store = structuredClone(current);
    host = {
      authorize: vi.fn(async () => ({ allowed: true as const })),
      readCurrent: vi.fn(async () => store),
      validate: vi.fn(async () => []),
      verifyApproval: vi.fn(async () => ({ allowed: true as const })),
      apply: vi.fn(async ({ steps }) => {
        store = { version: '4', fields: { ...store.fields, ...Object.fromEntries(steps.map((step) => [step.field, step.to])) } };
        return { status: 'committed' as const, version: '4' };
      }),
    };
  });
  const apply = (made = plan(), acceptedConflicts: string[] = []) =>
    executeRecovery(host, { plan: made, principal: 'usr_ops', mode: 'apply', approval: 'apr_1', acceptedConflicts });

  it('is a dry run unless asked, and shows the validator the resulting record', async () => {
    expect(await executeRecovery(host, { plan: plan(), principal: 'usr_ops' })).toMatchObject({
      mode: 'dry-run',
      status: 'ready',
      steps: [{ field: 'total' }],
    });
    expect(host.validate.mock.calls[0]?.[0].next).toEqual({ total: number(540), note: string('paid') });
    expect(host.apply).not.toHaveBeenCalled();
    expect(host.verifyApproval).not.toHaveBeenCalled();
  });

  it('applies an approved plan once, under the version it was made for', async () => {
    const made = plan();
    expect(await apply(made)).toMatchObject({ status: 'committed', version: '4', readBack: 'matches' });
    expect(host.verifyApproval).toHaveBeenCalledWith({ principal: 'usr_ops', approval: 'apr_1', digest: made.digest, acceptedConflicts: [] });
    expect(host.apply).toHaveBeenCalledWith(expect.objectContaining({ expectedVersion: '3', idempotencyKey: made.digest }));
    expect(await apply(made)).toMatchObject({ status: 'refused', stage: 'current' });
    expect(host.apply).toHaveBeenCalledOnce();
  });

  it('accepts a plan that was stored with its keys reordered, and refuses a changed one', async () => {
    const made = plan();
    const reordered = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(made).reverse()))) as typeof made;
    expect(await executeRecovery(host, { plan: reordered, principal: 'usr_ops' })).toMatchObject({ status: 'ready' });
    const [step] = made.steps;
    const changed = { ...made, steps: [{ ...step!, to: number(1) }] };
    expect(await apply(changed)).toMatchObject({ status: 'refused', stage: 'plan' });
    expect(host.authorize).toHaveBeenCalledOnce();
  });

  it('reads nothing for a principal it does not authorize', async () => {
    host.authorize.mockResolvedValue({ allowed: false, reason: 'not on call' });
    expect(await apply()).toMatchObject({ status: 'refused', stage: 'authorize', reasons: ['not on call'] });
    expect(host.readCurrent).not.toHaveBeenCalled();
  });

  it.each(['authorize', 'readCurrent', 'validate', 'verifyApproval'] as const)('writes nothing when %s fails to run', async (check) => {
    host[check].mockRejectedValue(new Error('down'));
    expect(await apply()).toMatchObject({ status: 'refused' });
    expect(host.apply).not.toHaveBeenCalled();
  });

  it('writes nothing without a verified approval, against a business rule, or after an edit', async () => {
    host.verifyApproval.mockResolvedValueOnce({ allowed: false, reason: 'own approval' });
    expect(await apply()).toMatchObject({ stage: 'approve' });
    host.validate.mockResolvedValueOnce(['room already sold']);
    expect(await apply()).toMatchObject({ stage: 'validate', reasons: ['room already sold'] });
    store = { ...store, fields: { ...store.fields, total: number(70) } };
    expect(await apply()).toMatchObject({ stage: 'current', reasons: ['total changed since the plan was made'] });
    expect(host.apply).not.toHaveBeenCalled();
  });

  it('writes nothing once the record moved on, even when the values it would replace did not', async () => {
    store = { ...store, version: '4' };
    expect(await apply()).toMatchObject({ stage: 'current', reasons: ['The record is at version 4, not 3: plan again'] });
    expect(host.apply).not.toHaveBeenCalled();
  });

  it('needs every conflict accepted by id', async () => {
    const made = plan([...history.slice(0, 2), commit(3, [change('total', 54, 54)])]);
    expect(await apply(made)).toMatchObject({ stage: 'conflicts', reasons: ['later_change:3:total'] });
    expect(await apply(made, ['later_change:3:total'])).toMatchObject({ status: 'committed' });
  });

  it('refuses unsettled or contradictory evidence even when it is accepted and approved', async () => {
    const unsettled = plan([...history, { id: 'maybe', changes: [change('total', 54, 61)] }]);
    const mismatch = plan([...history.slice(0, 2), commit(3, [change('total', 99, 54)])]);
    for (const [made, id] of [
      [unsettled, 'unplaced_change:maybe:total'],
      [mismatch, 'statements_conflict:3:total'],
    ] as const) {
      const accepted = made.conflicts.map((conflict) => conflict.id);
      expect(accepted).toContain(id);
      const refusal = { status: 'refused', stage: 'plan', reasons: [`${id}: the evidence does not settle what happened`] };
      expect(await apply(made, accepted)).toMatchObject(refusal);
      expect(await executeRecovery(host, { plan: made, principal: 'usr_ops', acceptedConflicts: accepted })).toMatchObject(refusal);
    }
    expect(host.apply).not.toHaveBeenCalled();
  });

  it('never applies a plan with a blocked field', async () => {
    const hidden = [
      commit(1, [change('total', undefined, 540), change('card', undefined, '[redacted]')]),
      commit(2, [change('total', 540, 54), change('card', '[redacted]', 'x')]),
      history[2]!,
    ];
    expect(await apply(plan(hidden))).toMatchObject({ stage: 'plan', reasons: ['card: the earlier value is hidden'] });
  });

  it('does not claim a commit it was not told about', async () => {
    host.apply.mockResolvedValueOnce({ status: 'not_committed', reason: 'rolled back' });
    expect(await apply()).toMatchObject({ status: 'not_committed', reason: 'rolled back' });
    host.apply.mockResolvedValueOnce({ status: 'version_changed', version: '5' });
    expect(await apply()).toMatchObject({ status: 'refused', stage: 'current' });
    host.apply.mockRejectedValueOnce(new Error('connection lost'));
    expect(await apply()).toMatchObject({ status: 'outcome_unknown' });
    host.apply.mockResolvedValueOnce(undefined as never);
    expect(await apply()).toMatchObject({ status: 'outcome_unknown' });
    host.apply.mockResolvedValueOnce({ status: 'committed', version: '4' });
    expect(await apply()).toMatchObject({ status: 'committed', readBack: 'differs' });
  });
});
