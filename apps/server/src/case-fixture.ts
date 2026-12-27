import type { AuditEvent, CaseRecordRef } from '@logbird/contracts';
import { changeAttribution, createEvidence } from '@logbird/investigation';

/** Fictional events for the case unit tests: one hotel site, whose free text must never reach a customer. */
export const site = { type: 'site', id: 'site_palm' };
export const otherSite = { type: 'site', id: 'site_oak' };
/** The event's own commit statement, which speaks for all its changes. */
export const committed = (state = 'committed', record: CaseRecordRef = site) => ({
  'metadata.commit.record.type': record.type,
  'metadata.commit.record.id': record.id,
  'metadata.commit.state': state,
  'metadata.commit.at': '2026-12-20T09:00:01.000Z',
});
type Change = AuditEvent['changes'][number];
export const change = (field: string, before: string, after: string, stated: Partial<Change> = {}): Change => ({
  field,
  before,
  after,
  beforeKind: 'string',
  afterKind: 'string',
  ...stated,
});
/** A committed change that names its own record. */
export const of = (record: Change['record'], state: 'committed' | 'rolled_back' | 'unknown' = 'committed', id?: string): Partial<Change> => ({
  record,
  commit: { state, ...(id && { id }) },
});
export const named = (...records: CaseRecordRef[]) => records.map((record) => ({ ...record, name: 'SECRET-SITE' }));

export function event(id: string, patch: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id,
    projectId: 'prj',
    timestamp: '2026-12-20T09:00:00.000Z',
    receivedAt: '2026-12-20T09:00:02.000Z',
    environment: 'production',
    action: 'availability.changed',
    category: 'availability',
    outcome: 'success',
    severity: 'info',
    description: 'SECRET-DESCRIPTION call +15550100',
    actor: { type: 'user', id: 'usr_secret', name: 'SECRET-NAME', email: 'secret@example.test' },
    impersonator: null,
    executor: null,
    tenant: { id: 'hotel_palm', name: 'SECRET-TENANT' },
    source: null,
    targets: named(site),
    changes: [change('rooms', '5', '0', { beforeKind: 'number', afterKind: 'number' })],
    context: { operationId: '', parentEventId: '', requestId: '', traceId: '', ip: '192.0.2.1', userAgent: '' },
    attributes: committed(),
    conformance: 100,
    schemaVersion: '1',
    sdk: 'test',
    ...patch,
  };
}

export const evidenceOf = (...events: AuditEvent[]) =>
  createEvidence({ scope: { tenant: 'hotel_palm', environment: 'production' }, events, interpret: changeAttribution, reads: [], horizon: null });
