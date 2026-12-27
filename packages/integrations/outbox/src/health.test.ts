import { type CaptureHealth as ContractHealth, captureHealthSchema } from '@logbird/contracts';
import { expect, expectTypeOf, it } from 'vitest';
import { type CaptureHealth, type HealthFacts, judgeHealth } from './health';

const ago = (seconds: number) => new Date(Date.parse('2026-12-01T12:00:00.000Z') - seconds * 1000).toISOString();
const quiet: HealthFacts = {
  now: '2026-12-01T12:00:00.000000+00:00',
  empty: false,
  pending: 0,
  never_attempted: 0,
  in_flight: 0,
  interrupted: 0,
  awaiting_receipt: 0,
  oldest_at: null,
  ready_since: null,
  last_attempt_at: null,
  failures: [],
  rejected: 0,
  oldest_rejected_at: null,
  codes: [],
  last_delivered_at: ago(5),
};
const judge = (facts: Partial<HealthFacts>) => {
  const report = judgeHealth({ ...quiet, ...facts }, 'bookings', { warnAfterSeconds: 300, criticalAfterSeconds: 1800 });
  expect(captureHealthSchema.strict().parse(report)).toEqual(report);
  return { status: report.status, reasons: report.reasons.map(({ code, severity }) => `${code}:${severity}`) };
};

it('has the shape the contract declares', () => expectTypeOf<CaptureHealth>().toEqualTypeOf<ContractHealth>());

it.each<[string, Partial<HealthFacts>, string, string[]]>([
  ['a drained outbox', {}, 'ok', []],
  ['an outbox that never held an event', { empty: true, last_delivered_at: null }, 'no_data', []],
  ['a short backlog', { pending: 2, oldest_at: ago(20), ready_since: ago(20) }, 'ok', []],
  ['a created_at later than the report clock', { pending: 1, oldest_at: ago(-3), ready_since: null }, 'ok', []],
  [
    'an outage that is still being retried',
    {
      pending: 9,
      oldest_at: ago(900),
      ready_since: ago(900),
      last_attempt_at: ago(3),
      failures: [{ code: 'ingest_http_error', status: 502, count: 1 }],
    },
    'warning',
    ['backlog_delayed:warning'],
  ],
  [
    'a backlog nothing is sending',
    { pending: 9, oldest_at: ago(2000), ready_since: ago(2000), last_delivered_at: ago(2000) },
    'critical',
    ['drain_stalled:critical', 'backlog_delayed:critical'],
  ],
  [
    'a revoked key',
    { pending: 1, oldest_at: ago(4), failures: [{ code: 'ingest_http_error', status: 401, count: 1 }] },
    'critical',
    ['delivery_refused:critical'],
  ],
  ['rate limiting', { pending: 1, oldest_at: ago(4), failures: [{ code: 'ingest_http_error', status: 429, count: 1 }] }, 'ok', []],
  [
    'an unresolved rejection',
    { rejected: 1, oldest_rejected_at: ago(9), codes: [{ code: 'invalid_event', count: 1 }] },
    'critical',
    ['events_rejected:critical'],
  ],
])('judges %s', (_name, facts, status, reasons) => expect(judge(facts)).toEqual({ status, reasons }));
