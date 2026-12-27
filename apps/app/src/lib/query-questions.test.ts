import { compileQuestion, supportQuestionSchema } from '@logbird/contracts';
import { describe, expect, it } from 'vitest';
import { askedQuestion, buildQuestion, EXPLORER_QUESTIONS, missingInputs, questionDraft, questionLimits, questionText } from './query-questions';

const change = { id: 'value_changed', field: 'status', before: 'approved', after: 'rejected', record: { type: 'invoice', id: '42' } } as const;

describe('buildQuestion', () => {
  it('builds the paired change query the contract compiles', () => {
    const question = buildQuestion('value_changed', {
      field: ' status ',
      before: 'approved',
      after: 'rejected',
      recordType: 'invoice',
      recordId: '42',
    });
    expect(question).toEqual(change);
    expect(compileQuestion(change).q).toContain('change.before:"status:approved" AND change.after:"status:rejected"');
  });

  it('keeps the spaces of a changed value and ignores inputs of another question', () => {
    expect(buildQuestion('value_changed', { field: 'note', after: ' x ', action: 'left over' })).toEqual({
      id: 'value_changed',
      field: 'note',
      after: ' x ',
    });
  });

  it('names what is missing: required inputs, and both halves of a record', () => {
    expect(missingInputs('value_changed', { field: '  ' })).toEqual(['field']);
    expect(missingInputs('failures', { recordType: 'invoice' })).toEqual(['recordId']);
    expect(missingInputs('record_history', {})).toEqual(['recordType', 'recordId']);
    expect(buildQuestion('failures', { recordId: '42' })).toBeNull();
    expect(buildQuestion('did_action', { action: 'x'.repeat(257) })).toBeNull();
  });

  it('gives back the form of a question it built', () => {
    expect(buildQuestion(change.id, questionDraft(change))).toEqual(change);
  });
});

describe('askedQuestion', () => {
  const { q } = compileQuestion(change);

  it('is the question only while the query is exactly its own', () => {
    expect(askedQuestion(q, 'query', change)).toEqual(change);
    expect(askedQuestion(`${q} env:production`, 'query', change)).toBeUndefined();
    expect(askedQuestion(q, 'sql', change)).toBeUndefined();
    expect(askedQuestion(q, 'query', undefined)).toBeUndefined();
  });

  it('never claims an answer a query alone cannot give', () => {
    for (const question of [
      { id: 'number_changed', field: 'price', direction: 'increased' },
      { id: 'failed_after', action: 'payment.captured' },
    ] as const) {
      expect(askedQuestion(compileQuestion(question).q, 'query', question)).toBeUndefined();
      expect(EXPLORER_QUESTIONS.map(({ id }): string => id)).not.toContain(question.id);
    }
  });
});

it('reads every offered question as a sentence with its limits', () => {
  expect(questionText(change)).toBe('Who changed status from approved to rejected for invoice 42');
  expect(questionText({ id: 'failures', action: 'invoice.send' })).toBe('What failed in invoice.send');
  expect(questionText({ id: 'on_behalf', person: 'usr_1' })).toBe('What usr_1 did on behalf of someone else');
  for (const { id } of EXPLORER_QUESTIONS) {
    const question = buildQuestion(id, { field: 'status', action: 'a.b', recordType: 'invoice', recordId: '42' });
    if (!question) throw new Error(`${id} was not built`);
    expect(supportQuestionSchema.safeParse(question).success).toBe(true);
    expect(questionText(question)).toContain('invoice 42');
    expect(questionLimits(question).every(Boolean)).toBe(true);
  }
});
