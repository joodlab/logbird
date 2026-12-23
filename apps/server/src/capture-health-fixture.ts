import type { CaptureHealth } from '@logbird/contracts';

/** A readable report of an outbox with nothing waiting. */
export const captureReport = (source: string, more: Partial<CaptureHealth> = {}): CaptureHealth => ({
  schema: 'logbird.capture-health.v1',
  source,
  checkedAt: new Date().toISOString(),
  status: 'ok',
  reasons: [],
  pending: {
    count: 0,
    neverAttempted: 0,
    inFlight: 0,
    interrupted: 0,
    awaitingReceipt: 0,
    oldestAt: null,
    oldestAgeSeconds: null,
    lastAttemptAt: null,
    failures: [],
  },
  rejected: { unresolved: 0, oldestAt: null, codes: [] },
  delivered: { lastAt: null },
  thresholds: { warnAfterSeconds: 60, criticalAfterSeconds: 600 },
  ...more,
});
