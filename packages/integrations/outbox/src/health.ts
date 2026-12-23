/** The report's shape, checked against `captureHealthSchema` in @logbird/contracts. */
export type CaptureHealthStatus = 'ok' | 'warning' | 'critical' | 'no_data';
export type CaptureHealthReasonCode = 'events_rejected' | 'delivery_refused' | 'drain_stalled' | 'backlog_delayed';

export interface CaptureHealthReason {
  code: CaptureHealthReasonCode;
  severity: 'warning' | 'critical';
  /** Rejected or refused events. For the two backlog reasons, all pending events. */
  count: number;
}

export interface CaptureHealth {
  schema: 'logbird.capture-health.v1';
  /** Which outbox this is, from the `name` option. */
  source: string;
  /** The database clock when the report was read. A consumer must treat an old or missing report as unknown, not ok. */
  checkedAt: string;
  /** `no_data`: the outbox holds no event at all, which cannot be told apart from capture that never ran. */
  status: CaptureHealthStatus;
  reasons: CaptureHealthReason[];
  /** Committed events with no receipt yet. */
  pending: {
    count: number;
    /** Never sent. Any other pending event may already be stored in Logbird. */
    neverAttempted: number;
    inFlight: number;
    /** Leases that expired without a result: the process stopped, or lost the database, mid-delivery. */
    interrupted: number;
    /** Logbird answered `ingest_pending`: it is still settling an earlier write. */
    awaitingReceipt: number;
    oldestAt: string | null;
    oldestAgeSeconds: number | null;
    lastAttemptAt: string | null;
    /** Why events are still pending, from each one's last attempt. */
    failures: { code: string; status: number | null; count: number }[];
  };
  /** Events Logbird refused that nobody has corrected, requeued or dismissed. They are not in Logbird. */
  rejected: { unresolved: number; oldestAt: string | null; codes: { code: string; count: number }[] };
  /** The last receipt still in the outbox, or null. */
  delivered: { lastAt: string | null };
  thresholds: { warnAfterSeconds: number; criticalAfterSeconds: number };
}

/** What the health statement reads, before judging it. */
export interface HealthFacts {
  now: string;
  empty: boolean;
  pending: number;
  never_attempted: number;
  in_flight: number;
  interrupted: number;
  awaiting_receipt: number;
  oldest_at: string | null;
  ready_since: string | null;
  last_attempt_at: string | null;
  failures: { code: string; status: number | null; count: number }[];
  rejected: number;
  oldest_rejected_at: string | null;
  codes: { code: string; count: number }[];
  last_delivered_at: string | null;
}

const iso = (value: string | null) => (value === null ? null : new Date(value).toISOString());

/** An answer that repeating cannot fix: a bad key, a wrong endpoint, a body limit in a proxy. */
const refused = ({ code, status }: { code: string; status: number | null }) =>
  code === 'ingest_redirect' || (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429);

export function judgeHealth(facts: HealthFacts, source: string, thresholds: CaptureHealth['thresholds']): CaptureHealth {
  const now = Date.parse(facts.now);
  // A long business transaction can commit a created_at that is later than this statement's clock.
  const age = (at: string | null) => (at === null ? null : Math.max(0, Math.floor((now - Date.parse(at)) / 1000)));
  const oldestAge = age(facts.oldest_at);
  const reasons: CaptureHealthReason[] = [];
  if (facts.rejected) reasons.push({ code: 'events_rejected', severity: 'critical', count: facts.rejected });
  const refusedCount = facts.failures.filter(refused).reduce((sum, { count }) => sum + count, 0);
  if (refusedCount) reasons.push({ code: 'delivery_refused', severity: 'critical', count: refusedCount });
  // Events are due, yet nothing has tried to send any for the whole threshold: no drain is running.
  const sinceDue = age(facts.ready_since) ?? 0;
  const sinceAttempt = Math.min(age(facts.last_attempt_at) ?? Number.POSITIVE_INFINITY, age(facts.last_delivered_at) ?? Number.POSITIVE_INFINITY);
  if (facts.ready_since !== null && Math.min(sinceDue, sinceAttempt) >= thresholds.warnAfterSeconds)
    reasons.push({ code: 'drain_stalled', severity: 'critical', count: facts.pending });
  if (oldestAge !== null && oldestAge >= thresholds.warnAfterSeconds)
    reasons.push({
      code: 'backlog_delayed',
      severity: oldestAge >= thresholds.criticalAfterSeconds ? 'critical' : 'warning',
      count: facts.pending,
    });
  const worst = reasons.some(({ severity }) => severity === 'critical') ? 'critical' : reasons.length ? 'warning' : 'ok';
  return {
    schema: 'logbird.capture-health.v1',
    source,
    checkedAt: new Date(now).toISOString(),
    status: facts.empty ? 'no_data' : worst,
    reasons,
    pending: {
      count: facts.pending,
      neverAttempted: facts.never_attempted,
      inFlight: facts.in_flight,
      interrupted: facts.interrupted,
      awaitingReceipt: facts.awaiting_receipt,
      oldestAt: iso(facts.oldest_at),
      oldestAgeSeconds: oldestAge,
      lastAttemptAt: iso(facts.last_attempt_at),
      failures: facts.failures,
    },
    rejected: { unresolved: facts.rejected, oldestAt: iso(facts.oldest_rejected_at), codes: facts.codes },
    delivered: { lastAt: iso(facts.last_delivered_at) },
    thresholds,
  };
}
