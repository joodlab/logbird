import {
  CASE_GAPS,
  type CaseRecordRef,
  CUSTOMER_GAPS,
  type CustomerPolicy,
  type CustomerSummary,
  type InternalSummary,
  TRUNCATED_ATTRIBUTES,
} from '@logbird/contracts';
import type { Evidence, Fact } from '@logbird/investigation';

/** Both summaries are built on request from evidence read a moment ago. Nothing here is stored, so nothing outlives it. */
export interface SummaryInput {
  /** The case's evidence, in the order it was added. */
  selected: readonly { eventId: string; forCustomer: boolean }[];
  /** What is still readable of it, inside the case. */
  evidence: Evidence;
  record: CaseRecordRef | null;
  now: Date;
}

type Change = Fact['changes'][number];

/** What an event states about its changes: the producer's commit statement when it makes one. */
function factOf(evidence: Evidence, eventId: string): Fact | undefined {
  const facts = evidence.facts.filter((fact) => fact.eventId === eventId);
  return facts.find((fact) => fact.statedBy !== null) ?? facts[0];
}
const sameRecord = (a: CaseRecordRef, b: CaseRecordRef) => a.type === b.type && a.id === b.id;

function side(value: Change['before']): InternalSummary['facts'][number]['changes'][number]['before'] {
  if (value.stated === 'hidden') return { state: 'hidden' };
  if (value.stated !== 'value') return { state: 'not_stated' };
  if (value.value.kind === 'not_set') return { state: 'not_set' };
  return { state: 'value', text: value.value.kind === 'null' ? 'null' : value.value.text };
}

export function internalSummary(input: SummaryInput, history: InternalSummary['history']): InternalSummary {
  const { evidence } = input;
  const facts = [...evidence.events.values()].map((event) => {
    const fact = factOf(evidence, event.id);
    return {
      eventId: event.id,
      at: event.timestamp,
      receivedAt: event.receivedAt,
      action: event.action,
      outcome: event.outcome,
      actor: event.actor && { type: event.actor.type, id: event.actor.id, name: event.actor.name },
      onBehalfBy: event.impersonator,
      executor: event.executor && {
        type: event.executor.type,
        id: event.executor.id,
        jobId: event.executor.jobId,
        attempt: event.executor.attempt,
      },
      records: event.targets.map(({ type, id }) => ({ type, id })),
      changes: (fact?.changes ?? []).map((change) => ({ field: change.field, before: side(change.before), after: side(change.after) })),
      settlement: fact?.settlement ?? ('unknown' as const),
      operationId: event.context.operationId || null,
      causedBy: event.context.parentEventId || null,
    };
  });
  const cut = [TRUNCATED_ATTRIBUTES.changes, TRUNCATED_ATTRIBUTES.changeFields];
  const found: Record<keyof typeof CASE_GAPS, string[]> = {
    no_evidence: [],
    evidence_unavailable: input.selected.map((entry) => entry.eventId).filter((id) => !evidence.events.has(id)),
    commit_not_stated: facts.filter((fact) => fact.changes.length && fact.settlement === 'unknown').map((fact) => fact.eventId),
    value_hidden: facts
      .filter((fact) => fact.changes.some((change) => change.before.state === 'hidden' || change.after.state === 'hidden'))
      .map((fact) => fact.eventId),
    changes_cut: facts
      .filter((fact) => cut.some((key) => Object.hasOwn(evidence.events.get(fact.eventId)?.attributes ?? {}, key)))
      .map((fact) => fact.eventId),
    cause_not_stated: facts.filter((fact) => !fact.causedBy).map((fact) => fact.eventId),
    cause_not_in_case: facts.filter((fact) => fact.causedBy && !evidence.events.has(fact.causedBy)).map((fact) => fact.eventId),
  };
  return {
    audience: 'internal',
    generatedAt: input.now.toISOString(),
    facts,
    gaps: (Object.keys(CASE_GAPS) as (keyof typeof CASE_GAPS)[])
      .filter((code) => found[code].length || (code === 'no_evidence' && !input.selected.length))
      .map((code) => ({ code, text: CASE_GAPS[code], eventIds: found[code] })),
    history,
  };
}

type CustomerFact = CustomerSummary['customer']['facts'][number];
type Show = CustomerPolicy['actions'][number]['fields'][number]['show'];
const STATUS_TEXT: Record<CustomerFact['status'], string> = {
  confirmed: 'confirmed',
  recorded: 'recorded, not confirmed',
  did_not_happen: 'did not take effect',
  failed: 'reported as not successful',
};

function statusOf(fact: Fact | undefined, outcome: string): CustomerFact['status'] {
  if (fact?.settlement === 'committed') return 'confirmed';
  if (fact?.settlement === 'not_committed' || fact?.settlement === 'rolled_back') return 'did_not_happen';
  return outcome === 'failure' || outcome === 'denied' ? 'failed' : 'recorded';
}

/** A plain number, or the administrator's own word for the value. Any other text from an event returns null. */
function customerValue(value: Change['after'], show: Show): string | null {
  if (value.stated !== 'value' || !('text' in value.value) || value.value.kind === 'json') return null;
  const { text } = value.value;
  if (show === 'number') return /^-?\d{1,30}(?:\.\d{1,30})?$/.test(text) ? text : null;
  return Object.hasOwn(show, text) ? (show[text] ?? null) : null;
}

/**
 * Only an event that staff selected, whose action an administrator allowed, and that is about the case's record is
 * described. Its words are the administrator's labels; its values appear only when the application stated a commit.
 */
export function customerSummary(input: SummaryInput, policy: CustomerPolicy): CustomerSummary {
  const { evidence, record } = input;
  const allowed = new Map(policy.actions.map((entry) => [entry.action, entry]));
  const review: CustomerSummary['review'] = { included: [], withheld: [], valuesWithheld: [] };
  const facts: CustomerFact[] = [];
  const order = new Map([...evidence.events.keys()].map((id, index) => [id, index]));
  const selected = [...input.selected].sort((a, b) => (order.get(a.eventId) ?? order.size) - (order.get(b.eventId) ?? order.size));
  for (const { eventId, forCustomer } of selected) {
    const event = evidence.events.get(eventId);
    const entry = event && allowed.get(event.action);
    const fact = event && factOf(evidence, eventId);
    const about =
      !event || !record || (fact?.statedBy ? sameRecord(fact.record, record) : event.targets.some((target) => sameRecord(target, record)));
    const reason = !forCustomer ? 'not_selected' : !event ? 'unavailable' : !entry ? 'action_not_allowed' : about ? null : 'other_record';
    if (reason || !event || !entry) {
      review.withheld.push({ eventId, reason: reason ?? 'unavailable' });
      continue;
    }
    const status = statusOf(fact, event.outcome);
    const changes: CustomerFact['changes'] = [];
    for (const field of entry.fields) {
      for (const change of (fact?.changes ?? []).filter((item) => item.field === field.field)) {
        const before = customerValue(change.before, field.show);
        const after = customerValue(change.after, field.show);
        if (status === 'confirmed' && after !== null) changes.push({ label: field.label, before, after });
        const beforeLeftOut = before === null && side(change.before).state !== 'not_set' && change.before.stated !== 'nothing';
        if (status !== 'confirmed' || after === null || beforeLeftOut) review.valuesWithheld.push({ eventId, field: field.field });
      }
    }
    review.included.push(eventId);
    const at = status === 'confirmed' && fact?.at ? new Date(fact.at).toISOString() : event.timestamp;
    facts.push({ at, label: entry.label, status, statusText: STATUS_TEXT[status], changes });
  }
  facts.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

  const withheld = new Set(review.withheld.map((entry) => entry.reason));
  const codes: Record<keyof typeof CUSTOMER_GAPS, boolean> = {
    nothing_to_describe: facts.length === 0,
    not_confirmed: facts.some((fact) => fact.status === 'recorded' || fact.status === 'failed'),
    not_described: withheld.has('not_selected') || withheld.has('action_not_allowed') || withheld.has('other_record'),
    unavailable: withheld.has('unavailable'),
    no_cause: facts.length > 0,
  };
  const gaps = (Object.keys(CUSTOMER_GAPS) as (keyof typeof CUSTOMER_GAPS)[])
    .filter((code) => codes[code])
    .map((code) => ({ code, text: CUSTOMER_GAPS[code] }));
  const lines = facts.map((fact) => {
    const values = fact.changes.map(({ label, before, after }) => ` ${label}: ${before === null ? after : `from ${before} to ${after}`}.`);
    return `${fact.at.slice(0, 16).replace('T', ' ')} UTC: ${fact.label} (${fact.statusText}).${values.join('')}`;
  });
  return {
    audience: 'customer',
    generatedAt: input.now.toISOString(),
    customer: { facts, gaps, text: [...lines, ...gaps.map((gap) => gap.text)].join('\n') },
    review,
  };
}
