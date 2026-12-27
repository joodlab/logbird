import { z } from 'zod';
import { formatChangeTerm, formatRecordTerm, quoteQueryValue } from './record-selector';

/**
 * Support questions as a fixed catalogue. Each one compiles to an ordinary Logbird query that the reader sees and can
 * edit, so an answer is always "the events this query found", never an interpretation of free text. Server and console
 * share this module: the query a form previews is the query the server runs.
 */

const text = z.string().trim().min(1).max(256);
/** A stored value, exactly as it is: a space at either end is part of it. */
const value = z.string().min(1).max(256);
export const recordRefSchema = z.strictObject({ type: z.string().trim().min(1).max(64), id: text });
export type CaseRecordRef = z.infer<typeof recordRefSchema>;
const record = recordRefSchema.optional();

export const supportQuestionSchema = z.discriminatedUnion('id', [
  z.strictObject({ id: z.literal('record_history'), record: recordRefSchema }).meta({ description: 'Everything recorded about one record.' }),
  z.strictObject({ id: z.literal('changed'), record }).meta({ description: 'What changed. With an end time: what changed before then.' }),
  z
    .strictObject({ id: z.literal('value_changed'), field: text, before: value.optional(), after: value.optional(), record })
    .meta({ description: 'Who changed a field, optionally from one exact value to another.' }),
  z
    .strictObject({ id: z.literal('number_changed'), field: text, direction: z.enum(['increased', 'decreased']), record })
    .meta({ description: 'Who raised or lowered a number, such as a price.' }),
  z
    .strictObject({ id: z.literal('did_action'), action: text, record })
    .meta({ description: 'Who did one action, such as opening a customer record.' }),
  z
    .strictObject({ id: z.literal('failures'), action: text.optional(), record })
    .meta({ description: 'What failed. With an action: earlier failures of the same action.' }),
  z
    .strictObject({ id: z.literal('failed_after'), action: text, record })
    .meta({ description: 'What failed in an operation after one of its actions succeeded, such as a payment.' }),
  z.strictObject({ id: z.literal('automated'), record }).meta({ description: 'Which changes an automated process made.' }),
  z
    .strictObject({ id: z.literal('on_behalf'), person: text.optional(), record })
    .meta({ description: 'What people did on behalf of someone else, optionally one person by id.' }),
]);
export type SupportQuestion = z.infer<typeof supportQuestionSchema>;

/** What an answer to a question cannot show. */
export const QUESTION_LIMITS = {
  recorded_only: 'Only what the application recorded in this time range can be found.',
  action_name: 'The action name must be the one your application records. Access that it does not record cannot be found.',
  one_change_checked:
    'One event can hold several changes, of several records. The query can match a part of the question in one change and the rest in another. `matches` names the events where one change meets all of it.',
  edited_query:
    'Each part of an edited query can be met by a different change of one event. An event it finds is not proof that one change meets all of it.',
  hidden_not_found: 'A change whose value was hidden before it reached Logbird cannot be found by that value.',
  listed_records: 'A change to a record that its event does not list as a target cannot be found by that record.',
  numbers_checked:
    'The query finds every change of this field. `matches` names the events where the number moved in this direction; a value that is not a plain decimal is undecided.',
  same_operation:
    'Events are linked by a shared operation id and by time. This does not show that the first action caused the failure, and work without an operation id is not found.',
  producer_types: 'Automation is recognised by the actor and executor types your application records.',
} as const;
export type QuestionLimit = keyof typeof QUESTION_LIMITS;

export interface QuestionPlan {
  /** The query that finds the answer. Show it, and let the reader edit it. */
  q: string;
  limits: readonly QuestionLimit[];
  /** Set for a two-step question: run this first, then search `q` only in the operations it found. */
  operationsFrom?: string;
}

const FAILED = 'outcome:(failure OR denied OR partial)';
const all = (...terms: (string | undefined)[]) => terms.filter(Boolean).join(' AND ');

export function compileQuestion(question: SupportQuestion): QuestionPlan {
  const about = question.record && formatRecordTerm(question.record.type, question.record.id);
  const ofRecord: readonly QuestionLimit[] = about ? ['one_change_checked', 'listed_records'] : [];
  switch (question.id) {
    case 'record_history':
      return { q: all(about), limits: ['recorded_only'] };
    case 'changed':
      return { q: all('_exists_:changes.field', about), limits: ['recorded_only', ...ofRecord] };
    case 'value_changed': {
      const { field, before, after } = question;
      const byValue = before !== undefined || after !== undefined;
      return {
        // Each term holds the field and its value to one change. Two terms can still be met by two changes.
        q: all(
          byValue ? undefined : `changes.field:${quoteQueryValue(field)}`,
          before === undefined ? undefined : formatChangeTerm('change.before', field, before),
          after === undefined ? undefined : formatChangeTerm('change.after', field, after),
          about,
        ),
        limits: [
          'recorded_only',
          ...(byValue ? (['hidden_not_found'] as const) : []),
          ...(before !== undefined && after !== undefined && !about ? (['one_change_checked'] as const) : ofRecord),
        ],
      };
    }
    case 'number_changed':
      return { q: all(`changes.field:${quoteQueryValue(question.field)}`, about), limits: ['recorded_only', 'numbers_checked', ...ofRecord] };
    case 'did_action':
      return { q: all(`action:${quoteQueryValue(question.action)}`, about), limits: ['recorded_only', 'action_name'] };
    case 'failures':
      return { q: all(FAILED, question.action && `action:${quoteQueryValue(question.action)}`, about), limits: ['recorded_only'] };
    case 'failed_after':
      return {
        q: FAILED,
        operationsFrom: all(`action:${quoteQueryValue(question.action)}`, 'outcome:success', '_exists_:operation', about),
        limits: ['recorded_only', 'action_name', 'same_operation'],
      };
    case 'automated':
      return {
        q: all('_exists_:changes.field', '(actor.type:(service OR system OR integration) OR executor.type:(worker OR scheduler OR script))', about),
        limits: ['recorded_only', 'producer_types', ...ofRecord],
      };
    case 'on_behalf':
      return {
        q: all(question.person ? `impersonator:${quoteQueryValue(question.person)}` : '_exists_:impersonator', about),
        limits: ['recorded_only'],
      };
  }
}

/** The second step of a two-step question, limited to the operations the first step found. */
export const inOperations = (q: string, operationIds: readonly string[]) => all(q, `operation:(${operationIds.map(quoteQueryValue).join(' OR ')})`);
