import type { CaseHistoryEntry } from '@logbird/contracts';
import { describe, expect, it } from 'vitest';
import { buildQuestion, casesSearchSchema, EMPTY_QUESTION, historyLine, matchOf, resolutionOf, sideText } from './case-copy';

const entry = (fields: Partial<CaseHistoryEntry>) => ({ at: '2026-12-20T09:00:00.000Z', by: null, ...fields }) as CaseHistoryEntry;
const record = { type: 'booking', id: 'bk_1001' };

describe('the cases page URL', () => {
  it('keeps the selected case, its view and the event to add', () => {
    expect(casesSearchSchema.parse({ case: 'case_1', view: 'customer', eventId: 'evt_1' })).toEqual({
      case: 'case_1',
      view: 'customer',
      eventId: 'evt_1',
    });
  });

  it('drops a value it does not know and keeps the rest', () => {
    expect(casesSearchSchema.parse({ tab: 'billing', view: 'evidence', status: 'open', mine: 'yes', case: 'case_1' })).toEqual({ case: 'case_1' });
  });
});

describe('history lines', () => {
  it.each([
    [{ type: 'opened' }, 'opened the case'],
    [{ type: 'opened', evidenceIds: ['evt_1'] }, 'opened the case with 1 event'],
    [{ type: 'updated', fields: ['title', 'ticketRef'] }, 'changed the title and the ticket'],
    [{ type: 'updated', fields: ['title', 'ticketRef', 'record'] }, 'changed the title, the ticket and the record'],
    [{ type: 'assigned', assignee: { memberId: 'mem_1', name: 'Nour Haddad' } }, 'assigned the case to Nour Haddad'],
    [{ type: 'assigned', assignee: null }, 'removed the assignee'],
    [{ type: 'evidence_changed', evidenceIds: ['a', 'b'], removedIds: ['c'] }, 'added or updated 2 events and removed 1 event'],
    [{ type: 'evidence_changed', removedIds: ['c'] }, 'removed 1 event'],
    [{ type: 'resolved', outcome: 'not_reproduced' }, 'resolved the case: Could not reproduce'],
    [{ type: 'reopened' }, 'reopened the case'],
  ] as const)('%j reads "%s"', (fields, line) => {
    expect(historyLine(entry(fields as Partial<CaseHistoryEntry>))).toBe(line);
  });
});

describe('the resolution of a case', () => {
  const history = [
    entry({ type: 'resolved', outcome: 'fixed' }),
    entry({ type: 'reopened' }),
    entry({ type: 'resolved', outcome: 'cause_confirmed' }),
  ];

  it('is the last one in its history', () => {
    expect(resolutionOf({ status: 'resolved', history })?.outcome).toBe('cause_confirmed');
  });

  it('is nothing for an open case, whatever it was resolved as before', () => {
    expect(resolutionOf({ status: 'open', history })).toBeNull();
  });
});

describe('a value in a change', () => {
  it('shows a stored value as it is, an empty one included', () => {
    expect(sideText({ state: 'value', text: ' 2 ' })).toEqual({ text: ' 2 ', stated: true });
    expect(sideText({ state: 'value', text: '' })).toEqual({ text: '', stated: true });
  });

  it.each([
    ['not_set', 'Not set'],
    ['hidden', 'Hidden'],
    ['not_stated', 'Not stated'],
    ['withheld', 'Not shown'],
  ] as const)('names a %s value', (state, text) => {
    expect(sideText({ state })).toEqual({ text, stated: false });
  });
});

describe('the question a search form asks', () => {
  it('asks about the record of the case', () => {
    expect(buildQuestion(EMPTY_QUESTION, record)).toEqual({ question: { id: 'changed', record } });
  });

  it('says which answers are still needed', () => {
    expect(buildQuestion({ ...EMPTY_QUESTION, id: 'value_changed', field: '  ' }, record)).toEqual({ missing: ['field'] });
    expect(buildQuestion({ ...EMPTY_QUESTION, id: 'did_action' }, null)).toEqual({ missing: ['action'] });
  });

  it('sends values exactly as typed, and only the inputs of the chosen question', () => {
    const form = { ...EMPTY_QUESTION, id: 'value_changed' as const, field: ' status ', before: ' open', after: '', action: 'booking.cancel' };
    expect(buildQuestion(form, record)).toEqual({ question: { id: 'value_changed', field: 'status', before: ' open', record } });
  });
});

describe('a search result against the question', () => {
  const matches = { yes: ['evt_yes'], undecided: ['evt_open'] };

  it('is a match, undecided or not a match', () => {
    expect(matchOf(matches, 'evt_yes')).toBe('yes');
    expect(matchOf(matches, 'evt_open')).toBe('undecided');
    expect(matchOf(matches, 'evt_other')).toBe('no');
  });

  it('is unmarked when the question does not check single changes', () => {
    expect(matchOf(null, 'evt_yes')).toBeNull();
  });
});
