import type { AuditEvent, CustomerPolicy } from '@logbird/contracts';
import { commitMetadata, createEvidence } from '@logbird/investigation';
import { describe, expect, it } from 'vitest';
import { customerSummary, internalSummary } from './case-summary';

const site = { type: 'site', id: 'site_palm' };
const now = new Date('2026-12-20T12:00:00.000Z');
const committed = (state = 'committed', record = site) => ({
  'metadata.commit.record.type': record.type,
  'metadata.commit.record.id': record.id,
  'metadata.commit.state': state,
  'metadata.commit.at': '2026-12-20T09:00:01.000Z',
});
const rooms = (before: string, after: string): AuditEvent['changes'] => [
  { field: 'rooms', before, after, beforeKind: 'number', afterKind: 'number' },
];

function event(id: string, patch: Partial<AuditEvent> = {}): AuditEvent {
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
    targets: [{ ...site, name: 'SECRET-SITE' }],
    changes: rooms('5', '0'),
    context: { operationId: '', parentEventId: '', requestId: '', traceId: '', ip: '192.0.2.1', userAgent: '' },
    attributes: committed(),
    conformance: 100,
    schemaVersion: '1',
    sdk: 'test',
    ...patch,
  };
}
const policy: CustomerPolicy = {
  actions: [
    {
      action: 'availability.changed',
      label: 'Room availability changed',
      fields: [
        { field: 'rooms', label: 'Rooms available', show: 'number' },
        { field: 'status', label: 'Status', show: { closed: 'Closed for sale', open: 'Open for sale' } },
      ],
    },
  ],
};
const input = (
  events: AuditEvent[],
  selected = events.map((entry) => ({ eventId: entry.id, forCustomer: true })),
  record: typeof site | null = site,
) => ({
  selected,
  record,
  now,
  evidence: createEvidence({
    scope: { tenant: 'hotel_palm', environment: 'production' },
    events,
    interpret: commitMetadata,
    reads: [],
    horizon: null,
  }),
});

describe('customer summary', () => {
  it('states a confirmed change in the administrator’s words and nothing else', () => {
    const summary = customerSummary(input([event('evt_1')]), policy);
    expect(summary.customer.facts).toEqual([
      {
        at: '2026-12-20T09:00:01.000Z',
        label: 'Room availability changed',
        status: 'confirmed',
        statusText: 'confirmed',
        changes: [{ label: 'Rooms available', before: '5', after: '0' }],
      },
    ]);
    expect(summary.customer.text).toBe(
      '2026-12-20 09:00 UTC: Room availability changed (confirmed). Rooms available: from 5 to 0.\nThis summary lists what was recorded. It does not say what caused it.',
    );
    expect(JSON.stringify(summary.customer)).not.toMatch(/SECRET|secret|evt_|usr_|site_palm|192\.0/);
  });

  it.each([
    ['no commit statement', { attributes: {} }, 'recorded'],
    ['an unknown commit', { attributes: committed('unknown') }, 'recorded'],
    ['a rollback', { attributes: committed('rolled_back') }, 'did_not_happen'],
    ['a reported failure', { attributes: {}, outcome: 'failure' }, 'failed'],
  ] as const)('gives no values for %s', (_, patch, status) => {
    const { customer, review } = customerSummary(input([event('evt_1', patch)]), policy);
    expect(customer.facts).toMatchObject([{ status, changes: [] }]);
    expect(customer.text).not.toMatch(/\b5\b/);
    expect(review.valuesWithheld).toEqual([{ eventId: 'evt_1', field: 'rooms' }]);
  });

  it('never repeats text or a hidden value from an event', () => {
    const text = (before: string, after: string): AuditEvent['changes'] => [
      { field: 'status', before, after, beforeKind: 'string', afterKind: 'string' },
    ];
    const shown = customerSummary(input([event('evt_1', { changes: text('open', 'closed') })]), policy);
    expect(shown.customer.facts[0]?.changes).toEqual([{ label: 'Status', before: 'Open for sale', after: 'Closed for sale' }]);
    for (const after of ['Call +15550100 now', '[redacted]', 'constructor']) {
      const summary = customerSummary(input([event('evt_1', { changes: text('open', after) })]), policy);
      expect(summary.customer.facts[0]?.changes, after).toEqual([]);
      expect(summary.review.valuesWithheld).toEqual([{ eventId: 'evt_1', field: 'status' }]);
    }
  });

  it('says why each event was left out, to staff only', () => {
    const events = [
      event('evt_unselected'),
      event('evt_other_action', { action: 'channel.mapping.changed' }),
      event('evt_other_record', { targets: [{ type: 'site', id: 'site_oak', name: '' }], attributes: {} }),
      event('evt_commit_of_other', {
        targets: [
          { ...site, name: '' },
          { type: 'booking', id: 'bkg_9', name: '' },
        ],
        attributes: committed('committed', { type: 'booking', id: 'bkg_9' }),
      }),
    ];
    const selected = [
      ...events.map((entry) => ({ eventId: entry.id, forCustomer: entry.id !== 'evt_unselected' })),
      { eventId: 'evt_gone', forCustomer: true },
    ];
    const { customer, review } = customerSummary(input(events, selected), policy);
    expect(Object.fromEntries(review.withheld.map((entry) => [entry.eventId, entry.reason]))).toEqual({
      evt_unselected: 'not_selected',
      evt_other_action: 'action_not_allowed',
      evt_other_record: 'other_record',
      evt_commit_of_other: 'other_record',
      evt_gone: 'unavailable',
    });
    expect(customer.facts).toEqual([]);
    expect(customer.gaps.map((gap) => gap.code)).toEqual(['not_described', 'unavailable', 'nothing_to_describe']);
  });

  it('describes nothing without a policy', () => {
    expect(customerSummary(input([event('evt_1')]), { actions: [] }).customer.facts).toEqual([]);
  });
});

describe('internal summary', () => {
  it('names the event behind every fact and lists what is missing', () => {
    const events = [
      event('evt_1', { context: { ...event('x').context, parentEventId: 'evt_gone' } }),
      event('evt_2', {
        attributes: {},
        changes: [{ field: 'token', before: '[redacted]', after: '[redacted]', beforeKind: 'string', afterKind: 'string' }],
      }),
    ];
    const selected = ['evt_1', 'evt_2', 'evt_old'].map((eventId) => ({ eventId, forCustomer: false }));
    const summary = internalSummary(input(events, selected), { retentionDays: 30, oldestEventAt: null });
    expect(summary.facts.map((fact) => [fact.eventId, fact.settlement])).toEqual([
      ['evt_1', 'committed'],
      ['evt_2', 'unknown'],
    ]);
    expect(summary.facts[1]?.changes).toEqual([{ field: 'token', before: { state: 'hidden' }, after: { state: 'hidden' } }]);
    expect(Object.fromEntries(summary.gaps.map((gap) => [gap.code, gap.eventIds]))).toEqual({
      evidence_unavailable: ['evt_old'],
      commit_not_stated: ['evt_2'],
      value_hidden: ['evt_2'],
      cause_not_stated: ['evt_2'],
      cause_not_in_case: ['evt_1'],
    });
    // Free text from an event stays in the event.
    expect(JSON.stringify(summary)).not.toContain('SECRET-DESCRIPTION');
  });

  it('says when a case holds no evidence', () => {
    expect(internalSummary(input([]), { retentionDays: 30, oldestEventAt: null }).gaps.map((gap) => gap.code)).toEqual(['no_evidence']);
  });
});
