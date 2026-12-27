import type { AlertGroup, AlertMinute } from '@logbird/clickhouse';
import {
  type AlertCondition,
  type AlertRuleKind,
  type CaptureProblem,
  type CaptureSourceHealth,
  captureHealthSchema,
  DEFAULT_CAPTURE_STALE_MINUTES,
} from '@logbird/contracts';
import type { CaptureHealthReport } from '@logbird/database';

const MINUTE_MS = 60_000;
const CLEAR_EVALUATIONS = 2;
const DEFAULT_QUIET_MINUTES = 15;

/** What a producer's outbox last said, as far as it can be trusted. Anything but a fresh, readable report is unknown. */
export function captureSourceHealth(
  source: string,
  row: Pick<CaptureHealthReport, 'receivedAt' | 'checkedAt' | 'report'> | undefined,
  now: Date,
  staleMinutes = DEFAULT_CAPTURE_STALE_MINUTES,
): CaptureSourceHealth {
  const report = captureHealthSchema.safeParse(row?.report).data ?? null;
  // A producer clock that runs ahead cannot keep an old report fresh.
  const age = row?.checkedAt ? +now - Math.min(+row.checkedAt, +row.receivedAt) : Number.POSITIVE_INFINITY;
  const unknownReason = !row
    ? 'missing'
    : !row.checkedAt || !report
      ? 'unreadable'
      : age > staleMinutes * MINUTE_MS
        ? 'stale'
        : report.status === 'no_data'
          ? 'no_data'
          : null;
  return {
    source,
    state: unknownReason || !report || report.status === 'no_data' ? 'unknown' : report.status,
    unknownReason,
    receivedAt: row?.receivedAt.toISOString() ?? null,
    checkedAt: row?.checkedAt?.toISOString() ?? null,
    staleMinutes,
    report,
  };
}

export type RuleState = {
  kind: AlertRuleKind;
  condition: AlertCondition;
  activeFrom: Date;
  armedAt: Date | null;
  evaluatedThrough: Date | null;
  lastMatchAt: Date | null;
  observedFrom: Date | null;
};
export type Reading = {
  /** Exclusive arrival-time end of this evaluation, or the current time for capture_health. */
  to: Date;
  /** False while Logbird itself may be missing events: absence then proves nothing. */
  current: boolean;
  projectCreatedAt: Date;
  minutes?: AlertMinute[];
  groups?: AlertGroup[];
  /** spike: the project had events before the baseline starts. */
  history?: boolean;
  capture?: CaptureSourceHealth;
};
export type Breach = { key: string | null; value: number; peak: number; expected?: number; problem?: CaptureProblem };
export type Decision = {
  breaches: Breach[];
  /** What happens to an open incident without a breach. `hold`: its state is unknown, so it stays open. */
  otherwise: 'resolve' | 'clear' | 'hold';
  armedAt: Date | null;
  lastMatchAt: Date | null;
};

/** The observed time a rule needs before the absence of something counts. */
function observationMinutes({ kind, condition }: Pick<RuleState, 'kind' | 'condition'>) {
  if (kind === 'silence') return condition.silenceMinutes ?? 0;
  if (kind === 'capture_health') return condition.staleMinutes ?? 0;
  return kind === 'threshold' && condition.comparator === '<' ? (condition.windowMinutes ?? 0) : 0;
}

/** Whether the rule can decide at `time`: it is armed, and it has watched for long enough since an outage. */
export function isArmed(rule: Pick<RuleState, 'kind' | 'condition' | 'armedAt' | 'observedFrom'>, time: Date) {
  return !!rule.armedAt && (!rule.observedFrom || +time - +rule.observedFrom >= observationMinutes(rule) * MINUTE_MS);
}

/** Kinds that can decide from the first evaluation. The others wait for data or history. */
export function armsImmediately(kind: AlertRuleKind, condition: AlertCondition) {
  return kind === 'match' || (kind === 'threshold' && condition.comparator === '>') || (kind === 'silence' && condition.silenceArm === 'now');
}

export function missedMinutes(evaluatedThrough: Date | null, to: Date) {
  return evaluatedThrough ? Math.max(1, Math.ceil((+to - +evaluatedThrough) / MINUTE_MS)) : 1;
}

/** Matches whose age in minutes is in `[fromAge, toAge)`. */
export function countBetween(minutes: readonly AlertMinute[], fromAge: number, toAge: number) {
  let total = 0;
  for (const { age, count } of minutes) if (age >= fromAge && age < toAge) total += count;
  return total;
}

export function decide(rule: RuleState, reading: Reading, open: boolean): Decision {
  const { condition } = rule;
  const { to, current, minutes = [] } = reading;
  const newest = minutes.reduce<Date | null>((latest, { lastReceivedAt }) => (latest && latest > lastReceivedAt ? latest : lastReceivedAt), null);
  const lastMatchAt = newest && (!rule.lastMatchAt || newest > rule.lastMatchAt) ? newest : rule.lastMatchAt;
  const decision = (breach: Breach | false, otherwise: Decision['otherwise'], armedAt = rule.armedAt): Decision => ({
    breaches: breach ? [breach] : [],
    otherwise,
    armedAt,
    lastMatchAt,
  });
  const single = (value: number, more?: Partial<Breach>): Breach => ({ key: null, value, peak: value, ...more });
  const windowMinutes = condition.windowMinutes ?? 0;

  switch (rule.kind) {
    case 'match': {
      const count = countBetween(minutes, 0, Number.POSITIVE_INFINITY);
      const quiet = !lastMatchAt || +to - +lastMatchAt >= (condition.quietMinutes ?? DEFAULT_QUIET_MINUTES) * MINUTE_MS;
      return decision((count > 0 || (open && !quiet)) && single(count), 'resolve');
    }
    case 'threshold': {
      const limit = condition.value ?? 0;
      if (condition.groupBy) {
        const breaches = (reading.groups ?? []).filter(({ peak }) => peak > limit).map(({ key, count, peak }) => ({ key, value: count, peak }));
        return { breaches, otherwise: 'clear', armedAt: rule.armedAt, lastMatchAt };
      }
      const count = countBetween(minutes, 0, windowMinutes);
      if (condition.comparator === '>') {
        // After a gap, look at every minute that was missed, not only at the current window.
        let peak = count;
        for (let age = 1; age < missedMinutes(rule.evaluatedThrough, to); age++)
          peak = Math.max(peak, countBetween(minutes, age, age + windowMinutes));
        return decision(peak > limit && single(count, { peak }), 'clear');
      }
      if (count >= limit) return decision(false, 'clear', rule.armedAt ?? to);
      // A count that is too low proves something only when the whole window was observed.
      const observed = +to - +reading.projectCreatedAt >= windowMinutes * MINUTE_MS;
      const armedAt = rule.armedAt ?? (observed ? to : null);
      return decision((open || (current && isArmed({ ...rule, armedAt }, to))) && single(count), 'hold', armedAt);
    }
    case 'spike': {
      const armedAt = rule.armedAt ?? (reading.history ? to : null);
      if (!armedAt) return decision(false, 'hold');
      const baseline = condition.baselineMinutes ?? 1440;
      let spike: Breach | false = false;
      for (let age = 0; age < missedMinutes(rule.evaluatedThrough, to); age++) {
        const value = countBetween(minutes, age, age + windowMinutes);
        const expected = (countBetween(minutes, age + windowMinutes, age + windowMinutes + baseline) / baseline) * windowMinutes;
        if (value >= (condition.minCount ?? 1) && value >= (condition.factor ?? 1) * expected && (!spike || value > spike.peak))
          spike = { key: null, value: countBetween(minutes, 0, windowMinutes), peak: value, expected };
      }
      return decision(spike, 'clear', armedAt);
    }
    case 'silence': {
      const armedAt = rule.armedAt ?? (lastMatchAt ? to : null);
      const since = Math.max(+(lastMatchAt ?? 0), condition.silenceArm === 'now' ? +rule.activeFrom : 0);
      const silent = (+to - since) / MINUTE_MS;
      if (!armedAt || silent < (condition.silenceMinutes ?? 0)) return decision(false, armedAt ? 'resolve' : 'hold', armedAt);
      return decision((open || (current && isArmed({ ...rule, armedAt }, to))) && single(Math.floor(silent)), 'hold', armedAt);
    }
    case 'capture_health': {
      const capture = reading.capture;
      if (!capture) return decision(false, 'hold');
      const report = capture.report;
      const undelivered = report ? report.pending.count + report.rejected.unresolved : 0;
      const armedAt = rule.armedAt ?? (capture.receivedAt || +to - +rule.activeFrom >= capture.staleMinutes * MINUTE_MS ? to : null);
      const problem = capture.unknownReason ?? (capture.state === 'warning' || capture.state === 'critical' ? capture.state : null);
      if (!problem || (problem === 'warning' && condition.captureSeverity === 'critical')) return decision(false, 'resolve', armedAt);
      // The producer may have been unable to report while Logbird was down, or have only just started.
      const absent = problem === 'missing' || problem === 'stale' || problem === 'no_data';
      const watched = +to - Math.max(+rule.activeFrom, +(rule.observedFrom ?? 0)) >= capture.staleMinutes * MINUTE_MS;
      return decision((open || !absent || (current && watched)) && single(undelivered, { problem }), 'hold', armedAt);
    }
  }
}

export type OpenIncident = { groupKey: string | null; clearCount: number; lastValue: number; peakValue: number };

/** Match incidents add up; the others show the latest reading. */
export function nextIncident(kind: AlertRuleKind, incident: OpenIncident, decision: Decision) {
  const breach = decision.breaches.find(({ key }) => key === incident.groupKey);
  if (breach) {
    const lastValue = kind === 'match' ? incident.lastValue + breach.value : breach.value;
    return { resolved: false, clearCount: 0, lastValue, peakValue: Math.max(incident.peakValue, lastValue, breach.peak), problem: breach.problem };
  }
  const clearCount = incident.clearCount + (decision.otherwise === 'clear' ? 1 : 0);
  return {
    resolved: decision.otherwise === 'resolve' || clearCount >= CLEAR_EVALUATIONS,
    clearCount,
    lastValue: incident.lastValue,
    peakValue: incident.peakValue,
  };
}
