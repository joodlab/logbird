import type { AlertCondition, AlertRuleKind, CaptureHealth } from '@logbird/contracts';
import { expect, it } from 'vitest';
import { captureSourceHealth, decide, isArmed, nextIncident, type Reading, type RuleState } from './alert-rules';

const now = new Date('2026-12-23T12:00:00.000Z');
const ago = (minutes: number) => new Date(+now - minutes * 60_000);
const rule = (kind: AlertRuleKind, condition: AlertCondition, state: Partial<RuleState> = {}): RuleState => ({
  kind,
  condition,
  activeFrom: ago(2880),
  armedAt: ago(2880),
  evaluatedThrough: ago(1),
  lastMatchAt: null,
  observedFrom: null,
  ...state,
});
const reading = (more: Partial<Reading> = {}): Reading => ({ to: now, current: true, projectCreatedAt: ago(10_000), minutes: [], ...more });
const at = (age: number, count = 1) => ({ age, count, lastReceivedAt: ago(age) });
const fires = (state: RuleState, more?: Partial<Reading>, open = false) => decide(state, reading(more), open).breaches.length > 0;

it('counts strictly above the limit, and finds a burst in the minutes a restart missed', () => {
  const above = rule('threshold', { windowMinutes: 5, comparator: '>', value: 3 });
  expect(fires(above, { minutes: [at(0, 3)] })).toBe(false);
  expect(fires(above, { minutes: [at(0, 2), at(4, 2)] })).toBe(true);
  expect(fires(above, { minutes: [at(0, 2), at(5, 2)] })).toBe(false);
  const missed = { ...above, evaluatedThrough: ago(30) };
  expect(decide(missed, reading({ minutes: [at(20, 4)] }), false).breaches).toEqual([{ key: null, value: 0, peak: 4 }]);
  expect(fires(above, { minutes: [at(20, 4)] })).toBe(false);
});

it('never opens a rule about absence while events may be missing, late or unobserved', () => {
  const quiet = rule('silence', { silenceMinutes: 30 }, { lastMatchAt: ago(31) });
  const low = rule('threshold', { windowMinutes: 30, comparator: '<', value: 5 });
  for (const absent of [quiet, low]) {
    expect(fires(absent)).toBe(true);
    expect(fires(absent, { current: false })).toBe(false);
    expect(fires({ ...absent, observedFrom: ago(29) })).toBe(false);
    expect(fires({ ...absent, observedFrom: ago(30) })).toBe(true);
    // An open incident stays open while its state is unknown.
    expect(fires(absent, { current: false }, true)).toBe(true);
  }
  expect(fires(low, { projectCreatedAt: ago(29) })).toBe(true);
  expect(fires({ ...low, armedAt: null }, { projectCreatedAt: ago(29) })).toBe(false);
  expect(isArmed({ ...quiet, observedFrom: ago(29) }, now)).toBe(false);
});

it('arms silence on the first match, or from the time it was saved, and resolves on the next match', () => {
  const waiting = rule('silence', { silenceMinutes: 30, silenceArm: 'first_event' }, { armedAt: null });
  expect(decide(waiting, reading(), false)).toMatchObject({ breaches: [], armedAt: null });
  expect(decide(waiting, reading({ minutes: [at(3)] }), false)).toMatchObject({ breaches: [], armedAt: now, lastMatchAt: ago(3) });
  const fromNow = rule('silence', { silenceMinutes: 30, silenceArm: 'now' }, { activeFrom: ago(29) });
  expect(fires(fromNow)).toBe(false);
  expect(fires({ ...fromNow, activeFrom: ago(30) })).toBe(true);
  expect(decide({ ...waiting, armedAt: ago(60), lastMatchAt: ago(50) }, reading({ minutes: [at(0)] }), true)).toMatchObject({
    breaches: [],
    otherwise: 'resolve',
  });
});

it('compares a spike with its baseline only once there is history', () => {
  const spike = rule('spike', { windowMinutes: 10, baselineMinutes: 100, factor: 3, minCount: 10 });
  const steady = Array.from({ length: 10 }, (_, index) => at(10 + index * 10, 5));
  expect(decide(spike, reading({ minutes: [at(0, 15), ...steady] }), false).breaches).toEqual([{ key: null, value: 15, peak: 15, expected: 5 }]);
  expect(fires(spike, { minutes: [at(0, 14), ...steady] })).toBe(false);
  expect(fires(spike, { minutes: [at(0, 9)] })).toBe(false);
  expect(fires({ ...spike, armedAt: null }, { minutes: [at(0, 90)], history: false })).toBe(false);
  expect(fires({ ...spike, armedAt: null }, { minutes: [at(0, 90)], history: true })).toBe(true);
});

it('keeps a match open until it is quiet, and resolves a threshold after two clear evaluations', () => {
  const match = rule('match', { quietMinutes: 15 }, { lastMatchAt: ago(14) });
  expect(fires(match)).toBe(false);
  expect(fires(match, {}, true)).toBe(true);
  expect(decide({ ...match, lastMatchAt: ago(15) }, reading(), true)).toMatchObject({ breaches: [], otherwise: 'resolve' });

  const incident = { groupKey: null, clearCount: 0, lastValue: 4, peakValue: 4 };
  const clear = decide(rule('threshold', { windowMinutes: 5, comparator: '>', value: 3 }), reading(), true);
  const once = nextIncident('threshold', incident, clear);
  expect(once).toMatchObject({ resolved: false, clearCount: 1 });
  expect(nextIncident('threshold', { ...incident, clearCount: 1 }, clear).resolved).toBe(true);
  const again = decide(match, reading({ minutes: [at(0, 2)] }), true);
  expect(nextIncident('match', incident, again)).toMatchObject({ resolved: false, lastValue: 6, peakValue: 6 });
});

it('treats every report that is not fresh and readable as unknown', () => {
  const report = (status: CaptureHealth['status'], checkedAt = now): CaptureHealth => ({
    schema: 'logbird.capture-health.v1',
    source: 'orders',
    checkedAt: checkedAt.toISOString(),
    status,
    reasons: [],
    pending: {
      count: 4,
      neverAttempted: 4,
      inFlight: 0,
      interrupted: 0,
      awaitingReceipt: 0,
      oldestAt: null,
      oldestAgeSeconds: null,
      lastAttemptAt: null,
      failures: [],
    },
    rejected: { unresolved: 1, oldestAt: null, codes: [] },
    delivered: { lastAt: null },
    thresholds: { warnAfterSeconds: 60, criticalAfterSeconds: 600 },
  });
  const health = (status: CaptureHealth['status'], checkedAt: Date | null = now, receivedAt = now) =>
    captureSourceHealth('orders', { receivedAt, checkedAt, report: report(status) }, now, 15);
  const problem = (capture: ReturnType<typeof health>, state: Partial<RuleState> = {}, open = false, current = true) =>
    decide(
      rule('capture_health', { captureSource: 'orders', captureSeverity: 'critical', staleMinutes: 15 }, state),
      reading({ capture, current }),
      open,
    );

  expect(health('ok')).toMatchObject({ state: 'ok', unknownReason: null });
  expect(captureSourceHealth('orders', undefined, now)).toMatchObject({ state: 'unknown', unknownReason: 'missing' });
  expect(health('ok', null)).toMatchObject({ state: 'unknown', unknownReason: 'unreadable' });
  expect(health('ok', ago(16))).toMatchObject({ state: 'unknown', unknownReason: 'stale' });
  // The producer's clock runs ahead, but the report arrived long ago.
  expect(health('ok', new Date(+now + 3_600_000), ago(16))).toMatchObject({ state: 'unknown', unknownReason: 'stale' });
  expect(health('no_data')).toMatchObject({ state: 'unknown', unknownReason: 'no_data' });

  expect(problem(health('critical')).breaches).toEqual([{ key: null, value: 5, peak: 5, problem: 'critical' }]);
  expect(problem(health('ok'), {}, true)).toMatchObject({ breaches: [], otherwise: 'resolve' });
  expect(problem(health('warning'), {}, true)).toMatchObject({ breaches: [], otherwise: 'resolve' });
  for (const unknown of [health('ok', null), health('ok', ago(16)), health('no_data'), captureSourceHealth('orders', undefined, now)]) {
    expect(problem(unknown).breaches).toHaveLength(1);
    expect(problem(unknown, {}, true).breaches).toHaveLength(1);
  }
  // Logbird itself was not reachable for long enough, or the rule is new: a report could not have arrived yet.
  expect(problem(health('ok', ago(16)), { observedFrom: ago(14) }).breaches).toEqual([]);
  expect(problem(captureSourceHealth('orders', undefined, now), { activeFrom: ago(14), armedAt: null })).toMatchObject({
    breaches: [],
    armedAt: null,
  });
});
