import {
  type CASE_OUTCOMES,
  type CaseDetail,
  type CaseGap,
  type CaseHistoryEntry,
  type CaseRecordRef,
  type CustomerSummary,
  type InternalSummary,
  type RelatedEvidenceResponse,
  type SupportQuestion,
  supportQuestionSchema,
} from '@logbird/contracts';
import { z } from 'zod';
import { pluralize } from '@/lib/format';

/** URL state of the cases page. Customer references, record ids and questions are never part of it. */
export const casesSearchSchema = z.object({
  tab: z.enum(['requests', 'safeguards']).optional().catch(undefined),
  case: z.string().optional().catch(undefined),
  view: z.enum(['search', 'customer', 'history']).optional().catch(undefined),
  status: z.enum(['resolved', 'all']).optional().catch(undefined),
  mine: z.boolean().optional().catch(undefined),
  /** An event to add to a case, set by the Explorer's link. */
  eventId: z.string().max(256).optional().catch(undefined),
});
export type CasesSearch = z.infer<typeof casesSearchSchema>;

type Outcome = (typeof CASE_OUTCOMES)[number];
export const OUTCOME_LABELS: Record<Outcome, string> = {
  cause_confirmed: 'Cause confirmed',
  fixed: 'Fixed',
  expected_behaviour: 'Working as intended',
  not_reproduced: 'Could not reproduce',
  insufficient_evidence: 'Not enough evidence',
};

type Settlement = InternalSummary['facts'][number]['settlement'];
export const SETTLEMENT_LABELS: Record<Settlement, string> = {
  committed: 'Confirmed',
  not_committed: 'Did not happen',
  rolled_back: 'Rolled back',
  unknown: 'Not confirmed',
  conflicting: 'Conflicting confirmations',
  mixed: 'Partly confirmed',
};

type Side = InternalSummary['facts'][number]['changes'][number]['before'];
/** A value as the team reads it. Anything but a stored value is named, never shown as an empty cell. */
export function sideText(side: Side): { text: string; stated: boolean } {
  if (side.state === 'value') return { text: side.text ?? '', stated: true };
  const text = { not_set: 'Not set', hidden: 'Hidden', not_stated: 'Not stated', withheld: 'Not shown' }[side.state];
  return { text, stated: false };
}

type Withheld = CustomerSummary['review']['withheld'][number]['reason'];
export const WITHHELD_LABELS: Record<Withheld, string> = {
  not_selected: 'Not marked for the customer',
  action_not_allowed: 'Its action is not in the customer wording',
  unavailable: 'Cannot be read any more',
  other_record: 'About another record',
  record_not_stated: 'Does not say which record it changed',
};
type ValueWithheld = CustomerSummary['review']['valuesWithheld'][number]['reason'];
export const VALUE_WITHHELD_LABELS: Record<ValueWithheld, string> = {
  other_record: 'belongs to another record',
  record_not_stated: 'does not say which record it belongs to',
  several_records: 'the summary covers more than one record',
  not_confirmed: 'not confirmed',
  conflicting: 'conflicting statements',
  changes_cut: 'the event had more changes than are indexed',
  value_hidden: 'hidden before it reached Logbird',
  not_stated: 'not stated',
  value_not_allowed: 'not in the customer wording',
};

/** What an event leaves open, said without the API's terms. Each line stands on its own under the event it is about. */
export const GAP_LABELS: Record<CaseGap['code'], string> = {
  no_evidence: 'No evidence has been added to this case.',
  evidence_unavailable: 'This event is not stored any more, or is outside this case.',
  record_not_stated: 'The event does not say which record a change belongs to.',
  other_record: 'The event also changed another record. Those changes are not shown.',
  commit_not_stated: 'The application did not confirm that this took effect.',
  conflicting_statements: 'The application gave conflicting confirmations of a change. None of them is used.',
  conflicting_values: 'Two confirmed changes of the same field disagree on its values.',
  statement_refused: 'A confirmation could not be used. It may name a record that the event does not.',
  value_hidden: 'A value was hidden before it reached Logbird.',
  changes_cut: 'The event had more changes than Logbird indexes.',
  cause_not_stated: 'The event does not name what caused it.',
  cause_not_in_case: 'The event names a cause that is not in this case.',
};

export const CAUSES_END: Record<RelatedEvidenceResponse['causesEnd'], string> = {
  no_parent_stated: 'The earliest event names no cause.',
  parent_unavailable: 'The next cause it names cannot be read.',
  parent_not_read: 'It names more causes than were read.',
  cycle: 'The causes it names form a loop.',
};

export const recordLabel = (record: CaseRecordRef) => `${record.type} ${record.id}`;

const list = (words: readonly string[]) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);
const FIELD_WORDS: Record<string, string> = { title: 'the title', ticketRef: 'the ticket', record: 'the record', question: 'the question' };

/** One line of a case's history, after the person's name: "opened the case". */
export function historyLine(entry: CaseHistoryEntry): string {
  const added = entry.evidenceIds?.length ?? 0;
  const removed = entry.removedIds?.length ?? 0;
  switch (entry.type) {
    case 'opened':
      return added ? `opened the case with ${pluralize(added, 'event')}` : 'opened the case';
    case 'updated':
      return `changed ${list((entry.fields ?? []).map((field) => FIELD_WORDS[field] ?? field)) || 'the case'}`;
    case 'assigned':
      return entry.assignee ? `assigned the case to ${entry.assignee.name}` : 'removed the assignee';
    case 'shared':
      return 'changed who can open the case';
    case 'evidence_changed': {
      const parts = [added ? `added or updated ${pluralize(added, 'event')}` : '', removed ? `removed ${pluralize(removed, 'event')}` : ''];
      return parts.filter(Boolean).join(' and ') || 'changed the evidence';
    }
    case 'resolved':
      return `resolved the case: ${entry.outcome ? OUTCOME_LABELS[entry.outcome] : 'no outcome recorded'}`;
    case 'reopened':
      return 'reopened the case';
  }
}

/** The resolution a resolved case stands on: the last one in its history. */
export const resolutionOf = (detail: Pick<CaseDetail, 'status' | 'history'>) =>
  detail.status === 'resolved' ? (detail.history.findLast((entry) => entry.type === 'resolved') ?? null) : null;

/* ---- Questions ---- */

type QuestionId = SupportQuestion['id'];
type Input = 'field' | 'before' | 'after' | 'direction' | 'action' | 'person';
export const QUESTIONS: { id: QuestionId; label: string; inputs: readonly Input[]; required?: readonly Input[]; needsRecord?: true }[] = [
  { id: 'changed', label: 'What changed', inputs: [] },
  { id: 'record_history', label: 'Everything recorded about the record', inputs: [], needsRecord: true },
  { id: 'value_changed', label: 'Who changed a field', inputs: ['field', 'before', 'after'], required: ['field'] },
  { id: 'number_changed', label: 'Who raised or lowered a number', inputs: ['field', 'direction'], required: ['field'] },
  { id: 'did_action', label: 'Who did an action', inputs: ['action'], required: ['action'] },
  { id: 'failures', label: 'What failed', inputs: ['action'] },
  { id: 'failed_after', label: 'What failed after an action succeeded', inputs: ['action'], required: ['action'] },
  { id: 'automated', label: 'What an automated process changed', inputs: [] },
  { id: 'on_behalf', label: 'What was done on behalf of someone else', inputs: ['person'] },
];
export const INPUT_LABELS: Record<Input, string> = {
  field: 'Field',
  before: 'From value',
  after: 'To value',
  direction: 'Direction',
  action: 'Action',
  person: 'Support agent ID',
};

export interface QuestionForm {
  id: QuestionId;
  field: string;
  before: string;
  after: string;
  direction: 'increased' | 'decreased';
  action: string;
  person: string;
}
export const EMPTY_QUESTION: QuestionForm = { id: 'changed', field: '', before: '', after: '', direction: 'increased', action: '', person: '' };

/**
 * The question a form asks, about the case's record when it has one. Values are sent exactly as typed: a space at either
 * end is part of a stored value. Returns the fields that still need an answer instead of a question the server would refuse.
 */
export function buildQuestion(form: QuestionForm, record: CaseRecordRef | null): { question: SupportQuestion } | { missing: Input[] } {
  const spec = QUESTIONS.find((entry) => entry.id === form.id);
  const missing = (spec?.required ?? []).filter((input) => !form[input].trim());
  if (missing.length) return { missing };
  const filled = (spec?.inputs ?? [])
    .filter((input) => form[input] !== '')
    .map((input) => [input, input === 'before' || input === 'after' ? form[input] : form[input].trim()]);
  const parsed = supportQuestionSchema.safeParse({ id: form.id, ...Object.fromEntries(filled), ...(record ? { record } : {}) });
  if (parsed.success) return { question: parsed.data };
  return {
    missing: [...new Set(parsed.error.issues.map((issue) => issue.path[0]).filter((key): key is Input => key !== undefined && key in INPUT_LABELS))],
  };
}

/** How one search result stands against the question, or null when the answer does not check single changes. */
export function matchOf(matches: { yes: string[]; undecided: string[] } | null, eventId: string): 'yes' | 'undecided' | 'no' | null {
  if (!matches) return null;
  if (matches.yes.includes(eventId)) return 'yes';
  return matches.undecided.includes(eventId) ? 'undecided' : 'no';
}
