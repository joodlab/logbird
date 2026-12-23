import { describe, expect, it } from 'vitest';
import { casePath, createCaseSchema, resolveCaseSchema, ticketRefSchema, ticketUrl, ticketUrlTemplateSchema } from './index';
import { compileQuestion, inOperations, type SupportQuestion, supportQuestionSchema } from './questions';
import { parseQueryExpression } from './query-syntax';
import { formatChangeTerm } from './record-selector';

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
      'change.before:"status:approved" AND change.after:"status:rejected"',
    );
    expect(compileQuestion({ id: 'failed_after', action: 'payment.captured' })).toMatchObject({
      q: 'outcome:(failure OR denied OR partial)',
      operationsFrom: 'action:"payment.captured" AND outcome:success AND _exists_:operation',
    });
  });

  it('ties each value to its own field, whatever the field and the value contain', () => {
    const plan = compileQuestion({ id: 'value_changed', field: 'plan:tier\\x', before: ' A:1', after: 'B*"2' });
    expect(() => parseQueryExpression(plan.q)).not.toThrow();
    expect(plan.q).toBe(
      [formatChangeTerm('change.before', 'plan:tier\\x', ' A:1'), formatChangeTerm('change.after', 'plan:tier\\x', 'B*"2')].join(' AND '),
    );
    // A space is part of a value, so it is not trimmed off the question either.
    expect(supportQuestionSchema.parse({ id: 'value_changed', field: 'a', before: ' x ' })).toMatchObject({ before: ' x ' });
  });

  it('says what a record or a value in the query cannot show', () => {
    const limits = (question: SupportQuestion) => compileQuestion(question).limits;
    expect(limits({ id: 'value_changed', field: 'status' })).toEqual(['recorded_only']);
    expect(limits({ id: 'value_changed', field: 'status', before: 'a' })).toEqual(['recorded_only', 'hidden_not_found']);
    expect(limits({ id: 'value_changed', field: 'status', before: 'a', after: 'b' })).toContain('one_change_checked');
    expect(limits({ id: 'changed', record: booking })).toEqual(['recorded_only', 'one_change_checked', 'listed_records']);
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
