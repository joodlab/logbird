import { describe, expect, it } from 'vitest';
import { casePath, createCaseSchema, resolveCaseSchema, ticketRefSchema, ticketUrl, ticketUrlTemplateSchema } from './index';
import { compileQuestion, eventMeetsQuestion, inOperations, type SupportQuestion } from './questions';
import { parseQueryExpression } from './query-syntax';

const change = (field: string, before: string, after: string, kind: 'string' | 'number' = 'string') => ({
  field,
  before,
  after,
  beforeKind: kind,
  afterKind: kind,
});

describe('support questions', () => {
  const booking = { type: 'booking', id: 'bkg "1" OR tenant:*' };
  const questions: SupportQuestion[] = [
    { id: 'record_history', record: booking },
    { id: 'changed', record: booking },
    { id: 'value_changed', field: 'status', before: 'approved', after: 'rejected', record: booking },
    { id: 'number_changed', field: 'price', direction: 'increased', record: booking },
    { id: 'did_action', action: 'customer.viewed', record: booking },
    { id: 'failures', action: 'booking.confirm', record: booking },
    { id: 'failed_after', action: 'payment.captured', record: booking },
    { id: 'automated', record: booking },
    { id: 'on_behalf', person: 'usr_1', record: booking },
  ];

  it.each(questions)('$id compiles to one parseable query, with every value quoted', (question) => {
    const plan = compileQuestion(question);
    for (const q of [plan.q, plan.operationsFrom, inOperations(plan.q, ['op "1"', 'op_2'])]) {
      if (q === undefined) continue;
      expect(() => parseQueryExpression(q)).not.toThrow();
      expect(q.replace(/"(?:[^"\\]|\\.)*"/g, '')).not.toContain('tenant');
    }
    expect(plan.limits).toContain('recorded_only');
  });

  it('writes the query a reader would', () => {
    expect(compileQuestion({ id: 'value_changed', field: 'status', before: 'approved', after: 'rejected' }).q).toBe(
      'changes.field:"status" AND changes.before:"approved" AND changes.after:"rejected"',
    );
    expect(compileQuestion({ id: 'failed_after', action: 'payment.captured' })).toMatchObject({
      q: 'outcome:(failure OR denied OR partial)',
      operationsFrom: 'action:"payment.captured" AND outcome:success AND _exists_:operation',
    });
  });

  it('needs one change to hold the field and both values', () => {
    const question = { id: 'value_changed', field: 'status', before: 'approved', after: 'rejected' } as const;
    expect(eventMeetsQuestion(question, { changes: [change('status', 'approved', 'rejected')] })).toBe('yes');
    // The query matches this event too: the field from one change, the values from another.
    expect(eventMeetsQuestion(question, { changes: [change('status', 'draft', 'sent'), change('review', 'approved', 'rejected')] })).toBe('no');
    expect(eventMeetsQuestion({ id: 'value_changed', field: 'status' }, { changes: [] })).toBeNull();
  });

  it.each([
    ['100', '120', 'yes'],
    ['100.00', '99.99', 'no'],
    ['-2', '-1.5', 'yes'],
    ['9007199254740992', '9007199254740993', 'yes'],
    ['100', '100.0', 'no'],
    ['EUR 10', 'EUR 20', 'undecided'],
    ['1e2', '1e3', 'undecided'],
  ])('compares %s with %s exactly', (before, after, verdict) => {
    const question = { id: 'number_changed', field: 'price', direction: 'increased' } as const;
    expect(eventMeetsQuestion(question, { changes: [change('price', before, after)] })).toBe(verdict);
  });
});

describe('links and references', () => {
  it('keeps personal data out of a ticket reference', () => {
    expect(ticketRefSchema.safeParse('SUP-1042').success).toBe(true);
    for (const value of ['guest@example.test', 'Nour Haddad', '../admin', '', 'https://x.test'])
      expect(ticketRefSchema.safeParse(value).success, value).toBe(false);
  });

  it('accepts only an https template that puts the ticket after the host', () => {
    expect(ticketUrl('https://support.example.test/t/{ticket}?view=1', 'SUP#1')).toBe('https://support.example.test/t/SUP%231?view=1');
    expect(ticketUrl(null, 'SUP-1')).toBeNull();
    expect(ticketUrlTemplateSchema.safeParse('https://support.example.test/t/{ticket}').success).toBe(true);
    for (const value of [
      'http://support.example.test/{ticket}',
      'https://{ticket}.example.test/',
      'https://support.example.test/',
      'https://support.example.test/{ticket}/{ticket}',
      'https://user:pass@support.example.test/{ticket}',
      'javascript:alert({ticket})',
    ])
      expect(ticketUrlTemplateSchema.safeParse(value).success, value).toBe(false);
  });

  it('links to a case with ids only', () => {
    expect(casePath('prj/1', 'case 1')).toBe('/p/prj%2F1/cases/case%201');
  });

  it('asks for evidence where an outcome states what happened', () => {
    expect(resolveCaseSchema.safeParse({ revision: 1, outcome: 'fixed' }).success).toBe(false);
    expect(resolveCaseSchema.safeParse({ revision: 1, outcome: 'insufficient_evidence' }).success).toBe(true);
    expect(createCaseSchema.safeParse({ title: 'x', tenantId: '', environment: 'production' }).success).toBe(false);
  });
});
