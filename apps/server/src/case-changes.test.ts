import type { AuditEvent, SupportQuestion } from '@logbird/contracts';
import { describe, expect, it } from 'vitest';
import { eventMeetsQuestion, readChanges } from './case-changes';
import { change, event, evidenceOf, named, of, otherSite, site } from './case-fixture';

const verdict = (question: SupportQuestion, patch: Partial<AuditEvent>) => {
  const asked = event('evt_1', { attributes: {}, ...patch });
  return eventMeetsQuestion(question, asked, readChanges(evidenceOf(asked)));
};

describe('one change has to meet the whole question', () => {
  const question = { id: 'value_changed', field: 'status', before: 'approved', after: 'rejected' } as const;

  it('needs the field and both values in one change', () => {
    expect(verdict(question, { changes: [change('status', 'approved', 'rejected')] })).toBe('yes');
    // The query finds this event: each value belongs to the field, but no change went from one to the other.
    expect(verdict(question, { changes: [change('status', 'approved', 'sent'), change('status', 'draft', 'rejected')] })).toBe('no');
    expect(verdict(question, { changes: [change('status', 'draft', 'sent'), change('review', 'approved', 'rejected')] })).toBe('no');
    expect(verdict({ id: 'value_changed', field: 'status' }, { changes: [change('status', 'a', 'b')] })).toBeNull();
  });

  it('needs the change to belong to the record asked about', () => {
    const about = { ...question, record: site };
    const targets = named(otherSite, site);
    const approved = (stated = {}) => [change('status', 'approved', 'rejected', stated), change('status', 'draft', 'sent', of(site))];
    expect(verdict(about, { targets, changes: approved(of(otherSite)) })).toBe('no');
    expect(verdict(about, { targets, changes: approved(of(site)) })).toBe('yes');
    expect(verdict(about, { targets, changes: approved() })).toBe('undecided');
    expect(verdict(about, { targets, changes: approved(of({ type: 'site', id: '[redacted]' })) })).toBe('undecided');
    // Any change of the record answers "what changed on it".
    expect(verdict({ id: 'changed', record: site }, { targets, changes: approved(of(otherSite)) })).toBe('yes');
    expect(verdict({ id: 'changed', record: site }, { targets, changes: [change('status', 'a', 'b', of(otherSite))] })).toBe('no');
  });

  it('never decides from a mask, a copy limit or a cut list', () => {
    const masked = { id: 'value_changed', field: 'card', after: '****1111' } as const;
    expect(verdict(masked, { changes: [change('card', 'a', '****1111')] })).toBe('undecided');
    expect(verdict(question, { changes: [change('status', '[redacted]', 'rejected')] })).toBe('undecided');
    expect(verdict(question, { changes: [change('status', 'approved', '[Truncated]')] })).toBe('undecided');
    expect(verdict(question, { changes: [change('status', '', 'rejected', { beforeKind: 'absent' })] })).toBe('no');
    const cut = { 'logbird.truncated.changes': '300' };
    expect(verdict(question, { changes: [change('status', 'a', 'b')], attributes: cut })).toBe('undecided');
    expect(verdict(question, { changes: [change('status', 'approved', 'rejected')], attributes: cut })).toBe('yes');
  });

  it('takes both numbers from one change of the record', () => {
    const raised = { id: 'number_changed', field: 'price', direction: 'increased', record: site } as const;
    const targets = named(otherSite, site);
    expect(verdict(raised, { targets, changes: [change('price', '10', '20', of(otherSite)), change('price', '30', '5', of(site))] })).toBe('no');
    expect(verdict(raised, { targets, changes: [change('price', '30', '5', of(otherSite)), change('price', '10', '20', of(site))] })).toBe('yes');
  });

  it.each([
    ['100', '120', 'yes'],
    ['100.00', '99.99', 'no'],
    ['-2', '-1.5', 'yes'],
    ['9007199254740992', '9007199254740993', 'yes'],
    ['100', '100.0', 'no'],
    ['EUR 10', 'EUR 20', 'undecided'],
    ['1e2', '1e3', 'undecided'],
  ])('compares %s with %s exactly', (before, after, expected) => {
    expect(verdict({ id: 'number_changed', field: 'price', direction: 'increased' }, { changes: [change('price', before, after)] })).toBe(expected);
  });
});
