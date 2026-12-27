import { compileQuestion, type QueryLang, type QuestionLimit, type SupportQuestion, supportQuestionSchema } from '@logbird/contracts';

/**
 * The support questions in the explorer. Each one is the contract's: it compiles to an ordinary query that the bar shows
 * and the reader can edit.
 */

/** Questions one query answers. `number_changed` and `failed_after` need a case search: a query alone finds more than they ask. */
export type ExplorerQuestion = Exclude<SupportQuestion, { id: 'number_changed' | 'failed_after' }>;
export type ExplorerQuestionId = ExplorerQuestion['id'];
export type QuestionInput = 'field' | 'before' | 'after' | 'action' | 'person' | 'recordType' | 'recordId';
export type QuestionDraft = Partial<Record<QuestionInput, string>>;

interface QuestionSpec {
  id: ExplorerQuestionId;
  label: string;
  inputs: readonly QuestionInput[];
  /** Inputs that must be filled. A question without any runs as it is. */
  required: readonly QuestionInput[];
}

const RECORD = ['recordType', 'recordId'] as const;

export const EXPLORER_QUESTIONS: readonly QuestionSpec[] = [
  { id: 'value_changed', label: 'Who changed a field', inputs: ['field', 'before', 'after', ...RECORD], required: ['field'] },
  { id: 'changed', label: 'What changed', inputs: RECORD, required: [] },
  { id: 'record_history', label: 'Everything recorded about a record', inputs: RECORD, required: RECORD },
  { id: 'did_action', label: 'Who did an action', inputs: ['action', ...RECORD], required: ['action'] },
  { id: 'failures', label: 'What failed', inputs: ['action', ...RECORD], required: [] },
  { id: 'automated', label: 'What an automated process changed', inputs: RECORD, required: [] },
  { id: 'on_behalf', label: 'What was done on behalf of someone else', inputs: ['person', ...RECORD], required: [] },
];

export const explorerQuestion = (id: ExplorerQuestionId) => EXPLORER_QUESTIONS.find((spec) => spec.id === id) as QuestionSpec;
const isExplorerQuestion = (question: SupportQuestion): question is ExplorerQuestion => EXPLORER_QUESTIONS.some((spec) => spec.id === question.id);

const filled = (value: string | undefined) => Boolean(value?.trim());

/** The inputs that still need a value. A record needs both its type and its ID. */
export function missingInputs(id: ExplorerQuestionId, draft: QuestionDraft): QuestionInput[] {
  const spec = explorerQuestion(id);
  const needsRecord = RECORD.some((input) => filled(draft[input]));
  return spec.inputs.filter((input) => (spec.required.includes(input) || (needsRecord && RECORD.some((r) => r === input))) && !filled(draft[input]));
}

/** The question a filled form asks, or null while it is incomplete or a value is too long. */
export function buildQuestion(id: ExplorerQuestionId, draft: QuestionDraft): ExplorerQuestion | null {
  const spec = explorerQuestion(id);
  if (missingInputs(id, draft).length) return null;
  const value = (input: QuestionInput) => (spec.inputs.includes(input) && draft[input] ? draft[input] : undefined);
  const text = (input: QuestionInput) => (filled(draft[input]) ? value(input) : undefined);
  const parsed = supportQuestionSchema.safeParse({
    id,
    ...(text('field') && { field: text('field') }),
    // A changed value is compared as stored, spaces included.
    ...(value('before') && { before: value('before') }),
    ...(value('after') && { after: value('after') }),
    ...(text('action') && { action: text('action') }),
    ...(text('person') && { person: text('person') }),
    ...(text('recordId') && { record: { type: text('recordType'), id: text('recordId') } }),
  });
  return parsed.success && isExplorerQuestion(parsed.data) ? parsed.data : null;
}

/** The form's values for a question that is already asked. */
export function questionDraft(question: ExplorerQuestion): QuestionDraft {
  const { record } = question;
  return {
    ...('field' in question && { field: question.field }),
    ...('before' in question && { before: question.before }),
    ...('after' in question && { after: question.after }),
    ...('action' in question && { action: question.action }),
    ...('person' in question && { person: question.person }),
    ...(record && { recordType: record.type, recordId: record.id }),
  };
}

/** The question, while `q` is still exactly the query it compiles to. An edited query is no longer that question. */
export function askedQuestion(q: string, lang: QueryLang, question: SupportQuestion | undefined): ExplorerQuestion | undefined {
  if (!question || lang === 'sql' || !isExplorerQuestion(question)) return undefined;
  return compileQuestion(question).q === q ? question : undefined;
}

/** A question in words: "Who changed status from approved to rejected". */
export function questionText(question: ExplorerQuestion): string {
  const about = question.record ? ` for ${question.record.type} ${question.record.id}` : '';
  switch (question.id) {
    case 'record_history':
      return `Everything recorded about ${question.record.type} ${question.record.id}`;
    case 'changed':
      return `What changed${about}`;
    case 'value_changed': {
      const from = question.before === undefined ? '' : ` from ${question.before}`;
      const to = question.after === undefined ? '' : ` to ${question.after}`;
      return `Who changed ${question.field}${from}${to}${about}`;
    }
    case 'did_action':
      return `Who did ${question.action}${about}`;
    case 'failures':
      return `What failed${question.action ? ` in ${question.action}` : ''}${about}`;
    case 'automated':
      return `What an automated process changed${about}`;
    case 'on_behalf':
      return `What ${question.person ? `${question.person} did` : 'was done'} on behalf of someone else${about}`;
  }
}

/** The contract's limits in the explorer's words: it lists events and does not check each change against the question. */
const LIMIT_TEXT: Record<QuestionLimit, string> = {
  recorded_only: 'Only activity your application recorded in this time range is included.',
  action_name: 'The action must match the recorded name exactly.',
  one_change_checked: 'If an event has several changes, different changes can match different parts of the question. Open the event to check.',
  edited_query: 'If an event has several changes, different changes can match different parts of the query.',
  hidden_not_found: 'Changes with a hidden value are not included.',
  listed_records: 'A record is found only in events that list it.',
  numbers_checked: 'Every change of this field is included, whether the number went up or down.',
  same_operation: 'A shared operation does not show that one action caused the other.',
  producer_types: 'Automation is recognized by the actor and executor types your application records.',
};

export const questionLimits = (question: ExplorerQuestion): string[] => compileQuestion(question).limits.map((limit) => LIMIT_TEXT[limit]);
