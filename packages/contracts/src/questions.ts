import { z } from 'zod';
import type { AuditEvent } from './events';
import { formatRecordTerm, quoteQueryValue } from './record-selector';

/**
 * Support questions as a fixed catalogue. Each one compiles to an ordinary Logbird query that the reader sees and can
 * edit, so an answer is always "the events this query found", never an interpretation of free text. Server and console
 * share this module: the query a form previews is the query the server runs.
 */

const text = z.string().trim().min(1).max(256);
export const recordRefSchema = z.strictObject({ type: z.string().trim().min(1).max(64), id: text });
export type CaseRecordRef = z.infer<typeof recordRefSchema>;
const record = recordRefSchema.optional();

export const supportQuestionSchema = z.discriminatedUnion('id', [
  z.strictObject({ id: z.literal('record_history'), record: recordRefSchema }).meta({ description: 'Everything recorded about one record.' }),
  z.strictObject({ id: z.literal('changed'), record }).meta({ description: 'What changed. With an end time: what changed before then.' }),
  z
    .strictObject({ id: z.literal('value_changed'), field: text, before: text.optional(), after: text.optional(), record })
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
    'The query can match a field name and a value that belong to different changes of one event. `matches` names the events where one change meets the whole question.',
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
  switch (question.id) {
    case 'record_history':
      return { q: all(about), limits: ['recorded_only'] };
    case 'changed':
      return { q: all('_exists_:changes.field', about), limits: ['recorded_only'] };
    case 'value_changed': {
      const { before, after } = question;
      return {
        q: all(
          `changes.field:${quoteQueryValue(question.field)}`,
          before && `changes.before:${quoteQueryValue(before)}`,
          after && `changes.after:${quoteQueryValue(after)}`,
          about,
        ),
        limits: ['recorded_only', ...(before || after ? (['one_change_checked'] as const) : [])],
      };
    }
    case 'number_changed':
      return { q: all(`changes.field:${quoteQueryValue(question.field)}`, about), limits: ['recorded_only', 'numbers_checked'] };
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
        limits: ['recorded_only', 'producer_types'],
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

/** Compares two plain decimals exactly. Null when either is something else, such as `1e3` or `EUR 10`. */
function compareDecimals(a: string, b: string): number | null {
  const parts = [a, b].map((value) => /^(-?)(\d{1,200})(?:\.(\d{1,200}))?$/.exec(value));
  const scale = Math.max(...parts.map((part) => part?.[3]?.length ?? 0));
  const [left, right] = parts.map((part) => (part ? BigInt(`${part[1]}${part[2]}${(part[3] ?? '').padEnd(scale, '0')}`) : null));
  if (left === null || left === undefined || right === null || right === undefined) return null;
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Whether one event meets the whole question, where its query alone cannot tell. Null for a question whose query is
 * already exact.
 */
export function eventMeetsQuestion(question: SupportQuestion, event: Pick<AuditEvent, 'changes'>): 'yes' | 'no' | 'undecided' | null {
  if (question.id === 'value_changed' && (question.before || question.after)) {
    const { field, before, after } = question;
    const met = event.changes.some(
      (change) => change.field === field && (before === undefined || change.before === before) && (after === undefined || change.after === after),
    );
    return met ? 'yes' : 'no';
  }
  if (question.id !== 'number_changed') return null;
  const orders = event.changes
    .filter((change) => change.field === question.field)
    .map((change) => (change.beforeKind === 'absent' || change.afterKind === 'absent' ? 0 : compareDecimals(change.before, change.after)));
  if (orders.includes(question.direction === 'increased' ? -1 : 1)) return 'yes';
  return orders.includes(null) ? 'undecided' : 'no';
}
