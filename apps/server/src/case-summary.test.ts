import type { AuditEvent, CustomerPolicy } from '@logbird/contracts';
import { describe, expect, it } from 'vitest';
import { change, committed, event, evidenceOf, named, of, otherSite, site } from './case-fixture';
import { customerSummary, internalSummary } from './case-summary';

const now = new Date('2026-12-20T12:00:00.000Z');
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
  evidence: evidenceOf(...events),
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
    expect(review.valuesWithheld).toEqual([{ eventId: 'evt_1', field: 'rooms', reason: 'not_confirmed' }]);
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
      expect(summary.review.valuesWithheld).toMatchObject([
        { eventId: 'evt_1', field: 'status', reason: after === '[redacted]' ? 'value_hidden' : 'value_not_allowed' },
      ]);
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

  /** Two sites in one event, the other one first: what is read first must not decide anything. */
  const both = event('evt_both', {
    targets: named(otherSite, site),
    attributes: {},
    changes: [
      change('rooms', '777', '888', of(otherSite)),
      change('rooms', '4', '2', of(site)),
      change('status', 'open', 'closed', of(otherSite, 'rolled_back')),
    ],
  });

  it('shows only the changes of the case’s record', () => {
    const { customer, review } = customerSummary(input([both]), policy);
    expect(customer.facts).toMatchObject([{ status: 'confirmed', changes: [{ label: 'Rooms available', before: '4', after: '2' }] }]);
    expect(JSON.stringify(customer)).not.toMatch(/777|888|closed/i);
    expect(review.valuesWithheld).toEqual([
      { eventId: 'evt_both', field: 'rooms', reason: 'other_record' },
      { eventId: 'evt_both', field: 'status', reason: 'other_record' },
    ]);
    expect(customerSummary(input([both], undefined, { type: 'site', id: 'site_none' }), policy).review.withheld).toEqual([
      { eventId: 'evt_both', reason: 'other_record' },
    ]);
  });

  it('gives no values of an event about several records when the case names none', () => {
    const { customer, review } = customerSummary(input([both], undefined, null), policy);
    expect(customer.facts).toMatchObject([{ status: 'partly_confirmed', changes: [] }]);
    expect(customer.gaps.map((gap) => gap.code)).toEqual(['not_confirmed', 'several_records', 'values_left_out', 'no_cause']);
    expect(new Set(review.valuesWithheld.map((entry) => entry.reason))).toEqual(new Set(['several_records']));
  });

  it('gives no values when separate events are about different records and the case names none', () => {
    const at = (id: string, record: typeof site, after: string) =>
      event(id, { targets: named(record), attributes: {}, changes: [change('rooms', '5', after, of(record))] });
    const [palm, oak] = [at('evt_palm', site, '1'), at('evt_oak', otherSite, '9')];
    const { customer, review } = customerSummary(input([palm, oak], undefined, null), policy);
    expect(customer.facts).toMatchObject([
      { status: 'confirmed', changes: [] },
      { status: 'confirmed', changes: [] },
    ]);
    expect(review.valuesWithheld.map(({ eventId, reason }) => [eventId, reason])).toEqual([
      ['evt_oak', 'several_records'],
      ['evt_palm', 'several_records'],
    ]);
    expect(customer.gaps.map((gap) => gap.code)).toContain('several_records');
    expect(JSON.stringify(customer)).not.toMatch(/site_|evt_|"[159]"/);

    const values = (events: AuditEvent[], selected?: { eventId: string; forCustomer: boolean }[], record: typeof site | null = null) =>
      customerSummary(input(events, selected, record), policy).customer.facts.flatMap((fact) => fact.changes.map(({ after }) => after));
    // One record throughout, or a record on the case, leaves nothing to mix up.
    expect(values([palm, at('evt_palm_2', site, '3')])).toEqual(['1', '3']);
    expect(values([palm, oak], undefined, site)).toEqual(['1']);
    // An event that the reply does not describe cannot be mistaken for anything in it.
    expect(
      values(
        [palm, oak],
        [
          { eventId: 'evt_palm', forCustomer: true },
          { eventId: 'evt_oak', forCustomer: false },
        ],
      ),
    ).toEqual(['1']);
    // A described event without values still would be.
    expect(values([palm, event('evt_other', { targets: named(otherSite), attributes: {}, changes: [] })])).toEqual([]);
    expect(values([palm, event('evt_unclear', { targets: named(site, otherSite), attributes: {} })])).toEqual([]);
  });

  it('confirms the committed change of a mixed event and nothing else in it', () => {
    const mixed = event('evt_1', {
      attributes: {},
      changes: [change('status', 'open', 'closed', of(site, 'rolled_back')), change('rooms', '4', '2', of(site))],
    });
    const { customer, review } = customerSummary(input([mixed]), policy);
    expect(customer.facts).toMatchObject([{ status: 'partly_confirmed', changes: [{ label: 'Rooms available', before: '4', after: '2' }] }]);
    expect(review.valuesWithheld).toEqual([{ eventId: 'evt_1', field: 'status', reason: 'not_confirmed' }]);
  });

  it.each<[string, Partial<AuditEvent>, string, string]>([
    [
      'a commit that names no record',
      { targets: named(site, otherSite), attributes: {}, changes: [change('rooms', '4', '2', { commit: { state: 'committed' } })] },
      'withheld',
      'record_not_stated',
    ],
    ['a masked record id', { changes: [change('rooms', '4', '2', of({ type: 'site', id: '****palm' }))] }, 'withheld', 'record_not_stated'],
    [
      'a masked id in the event’s own commit',
      { attributes: committed('committed', { type: 'site', id: '[redacted]' }) },
      'withheld',
      'record_not_stated',
    ],
    ['a cut record list', { attributes: { 'logbird.truncated.targets': '70' } }, 'withheld', 'record_not_stated'],
    ['a change against the event’s commit', { changes: [change('rooms', '4', '2', of(site, 'rolled_back'))] }, 'value', 'conflicting'],
    [
      'a commit id that was also rolled back',
      {
        attributes: {},
        changes: [change('rooms', '4', '2', of(site, 'committed', 'tx_1')), change('note', 'a', 'b', of(site, 'rolled_back', 'tx_1'))],
      },
      'value',
      'conflicting',
    ],
    [
      'two results for one field',
      { attributes: {}, changes: [change('rooms', '4', '2', of(site)), change('rooms', '4', '3', of(site))] },
      'value',
      'conflicting',
    ],
    [
      'a result next to a hidden one',
      { attributes: {}, changes: [change('rooms', '4', '2', of(site)), change('rooms', '[redacted]', '[redacted]', of(site))] },
      'value',
      'conflicting',
    ],
    ['a partly masked value', { changes: [change('rooms', '4', '****1111')] }, 'value', 'value_hidden'],
    ['a cut change list', { attributes: { ...committed(), 'logbird.truncated.changes': '300' } }, 'value', 'changes_cut'],
  ])('claims no value for %s', (_, patch, kind, reason) => {
    const { customer, review } = customerSummary(input([event('evt_1', patch)]), policy);
    expect(customer.facts.flatMap((fact) => fact.changes)).toEqual([]);
    expect(
      kind === 'value' ? new Set(review.valuesWithheld.map((entry) => entry.reason)) : new Set(review.withheld.map((entry) => entry.reason)),
    ).toEqual(new Set([reason]));
    expect(customer.gaps.map((gap) => gap.code)).toContain(kind === 'value' ? 'values_left_out' : 'not_described');
  });

  it('keeps back a value that another event of the case contradicts at the same version', () => {
    const at = (id: string, after: string, version = '4') =>
      event(id, { attributes: {}, changes: [change('rooms', '5', after, of({ ...site, version }))] });
    const shown = (...events: AuditEvent[]) =>
      customerSummary(input(events), policy).customer.facts.flatMap((fact) => fact.changes.map(({ after }) => after));
    expect(shown(at('evt_1', '0'), at('evt_2', '1'))).toEqual([]);
    expect(shown(at('evt_1', '0'), at('evt_2', '0'))).toEqual(['0', '0']);
    expect(shown(at('evt_1', '0'), at('evt_2', '1', '5'))).toEqual(['0', '1']);
  });

  it('describes a committed event that lists no changes', () => {
    expect(customerSummary(input([event('evt_1', { changes: [] })]), policy).customer.facts).toMatchObject([
      { at: '2026-12-20T09:00:01.000Z', status: 'confirmed', changes: [] },
    ]);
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
    expect(summary.facts[1]?.changes).toEqual([
      { field: 'token', before: { state: 'hidden' }, after: { state: 'hidden' }, record: site, settlement: 'unknown' },
    ]);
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

  it('leaves other records out and withholds a value whose record is unclear', () => {
    const events = [
      event('evt_1', {
        targets: named(otherSite, site),
        attributes: {},
        changes: [change('rooms', '777', '888', of(otherSite)), change('rooms', '4', '2', of(site)), change('status', '555', '666')],
      }),
    ];
    const summary = internalSummary(input(events), { retentionDays: 30, oldestEventAt: null });
    expect(summary.facts).toMatchObject([
      {
        settlement: 'mixed',
        changes: [
          { field: 'rooms', before: { text: '4' }, after: { text: '2' }, record: site, settlement: 'committed' },
          { field: 'status', before: { state: 'withheld' }, after: { state: 'withheld' }, record: null, settlement: 'unknown' },
        ],
      },
    ]);
    expect(JSON.stringify(summary)).not.toMatch(/777|888|555|666/);
    expect(summary.gaps.map((gap) => gap.code)).toEqual(['record_not_stated', 'other_record', 'commit_not_stated', 'cause_not_stated']);
    // Without a record on the case, every value stands next to the record it is about.
    const open = internalSummary(input(events, undefined, null), { retentionDays: 30, oldestEventAt: null });
    expect(open.facts[0]?.changes.map((entry) => [entry.after.text, entry.record])).toEqual([
      ['888', otherSite],
      ['2', site],
      ['666', null],
    ]);
  });

  it('names statements that contradict each other or cannot be used', () => {
    const events = [
      event('evt_1', { changes: [change('rooms', '4', '2', of(site, 'rolled_back'))] }),
      event('evt_2', { attributes: committed('committed', otherSite) }),
      event('evt_3', { attributes: {}, changes: [change('rooms', '4', '2', of(site)), change('rooms', '2', '1', of(site))] }),
    ];
    const summary = internalSummary(input(events), { retentionDays: 30, oldestEventAt: null });
    expect(summary.facts.map((fact) => fact.settlement)).toEqual(['conflicting', 'unknown', 'committed']);
    expect(Object.fromEntries(summary.gaps.map((gap) => [gap.code, gap.eventIds]))).toMatchObject({
      conflicting_statements: ['evt_1'],
      record_not_stated: ['evt_2'],
      statement_refused: ['evt_2'],
      conflicting_values: ['evt_3'],
    });
  });

  it('says when a case holds no evidence', () => {
    expect(internalSummary(input([]), { retentionDays: 30, oldestEventAt: null }).gaps.map((gap) => gap.code)).toEqual(['no_evidence']);
  });
});
