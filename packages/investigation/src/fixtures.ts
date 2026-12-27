import type { AuditEvent } from '@logbird/sdk/read';
import type { ChangeFact, EvidenceInput, ReadCoverage, RecordRef } from './evidence';
import { createEvidence } from './evidence';

// Fictional records for this package's tests.
export const scope = { tenant: 'biz_harbor', environment: 'production' };
export const booking: RecordRef = { type: 'booking', id: 'bkg_1' };
export const day = (n: number, time = '09:00') => `2026-11-${String(n).padStart(2, '0')}T${time}:00.000Z`;

type Change = AuditEvent['changes'][number];
const side = (value: unknown): [string, NonNullable<Change['beforeKind']>] => {
  if (value === undefined) return ['', 'absent'];
  if (value === null) return ['null', 'null'];
  if (typeof value === 'string') return [value, 'string'];
  if (typeof value === 'number' || typeof value === 'boolean') return [String(value), typeof value as 'number' | 'boolean'];
  return [JSON.stringify(value), 'json'];
};
/** `change('total', 540, 54)`; leave a value undefined for a side that was not sent. */
export function change(field: string, before: unknown, after: unknown): Change {
  const [beforeText, beforeKind] = side(before);
  const [afterText, afterKind] = side(after);
  return { field, before: beforeText, after: afterText, beforeKind, afterKind };
}

export interface FixtureEvent {
  id: string;
  at?: string;
  receivedAt?: string;
  outcome?: string;
  parent?: string;
  operation?: string;
  targets?: RecordRef[];
  changes?: Change[];
  tenant?: string;
  environment?: string;
  attributes?: Record<string, string>;
  /** What the producer states. Left out: nothing. */
  fact?: Partial<ChangeFact>;
}
export function event(input: FixtureEvent): AuditEvent {
  const timestamp = input.at ?? day(1);
  return {
    id: input.id,
    projectId: 'prj_fixture',
    timestamp,
    receivedAt: input.receivedAt ?? timestamp,
    environment: input.environment ?? scope.environment,
    action: 'booking.updated',
    category: 'booking',
    outcome: input.outcome ?? 'success',
    severity: 'info',
    description: '',
    actor: null,
    impersonator: null,
    executor: null,
    tenant: { id: input.tenant ?? scope.tenant, name: '' },
    source: null,
    targets: (input.targets ?? [booking]).map((target) => ({ ...target, name: '' })),
    changes: input.changes ?? [],
    context: { operationId: input.operation ?? '', parentEventId: input.parent ?? '', requestId: '', traceId: '', ip: '', userAgent: '' },
    attributes: input.attributes ?? {},
    conformance: 0,
    schemaVersion: '1',
    sdk: '',
  };
}

export const recordRead = (record: RecordRef = booking, over: Partial<ReadCoverage> = {}): ReadCoverage => ({
  selector: { kind: 'record', record },
  range: { from: day(1, '00:00'), to: '2299-12-31T23:59:59.999Z' },
  readAt: day(28),
  complete: true,
  ...over,
});

/** Evidence whose producer states exactly the facts given; a commit is complete and settles at its event's time. */
export function evidenceOf(events: FixtureEvent[], over: Partial<EvidenceInput> = {}) {
  const facts = new Map(events.map((input) => [input.id, input]));
  return createEvidence({
    scope,
    horizon: { retentionDays: 90, oldestEventAt: day(1) },
    reads: [recordRead()],
    events: events.map(event),
    interpret: ({ id, timestamp }) => {
      const fact = facts.get(id)?.fact;
      if (!fact) return null;
      return [
        {
          record: booking,
          settlement: 'committed',
          statedBy: 'fixture',
          at: timestamp,
          changes: 'all',
          changesComplete: true,
          omittedMeansNotSet: true,
          ...fact,
        },
      ];
    },
    ...over,
  });
}
/** A commit of `version` on the day of the same number. */
export const commit = (version: number, changes: Change[], over: Partial<FixtureEvent> = {}): FixtureEvent => ({
  id: `evt_${version}`,
  at: day(version),
  changes,
  ...over,
  fact: { version: String(version), ...(version === 1 ? { effect: 'create' } : { previousVersion: String(version - 1) }), ...over.fact },
});
