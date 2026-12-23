import {
  type AuditEvent,
  type CASE_GAPS,
  type CaseRecordRef,
  CUSTOMER_GAPS,
  type CustomerPolicy,
  type CustomerSummary,
  type InternalSummary,
} from '@logbird/contracts';
import type { Evidence, Settlement, Side } from '@logbird/investigation';
import { belongsTo, changesCut, disputedChanges, type EvidenceChange, evidenceGaps, gapList, readChanges, settlementsOf } from './case-changes';

/** Both summaries are built on request from evidence read a moment ago. Nothing here is stored, so nothing outlives it. */
export interface SummaryInput {
  /** The case's evidence, in the order it was added. */
  selected: readonly { eventId: string; forCustomer: boolean }[];
  /** What is still readable of it, inside the case. */
  evidence: Evidence;
  record: CaseRecordRef | null;
  now: Date;
}

function side(value: Side): InternalSummary['facts'][number]['changes'][number]['before'] {
  if (value.stated === 'hidden') return { state: 'hidden' };
  if (value.stated !== 'value') return { state: 'not_stated' };
  if (value.value.kind === 'not_set') return { state: 'not_set' };
  return { state: 'value', text: value.value.kind === 'null' ? 'null' : value.value.text };
}

export function internalSummary(input: SummaryInput, history: InternalSummary['history']): InternalSummary {
  const { evidence, record } = input;
  const changes = readChanges(evidence);
  const facts = [...evidence.events.values()].map((event) => {
    const [settlement = 'unknown', ...others] = settlementsOf(evidence, changes, event, record);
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
      changes: (changes.get(event.id) ?? []).flatMap((change) => {
        const owned = belongsTo(change, record);
        if (owned === 'no') return [];
        const shown = (value: Side) => (owned === 'yes' ? side(value) : { state: 'withheld' as const });
        return [
          { field: change.field, before: shown(change.before), after: shown(change.after), record: change.owner, settlement: change.settlement },
        ];
      }),
      settlement: others.length ? ('mixed' as const) : settlement,
      operationId: event.context.operationId || null,
      causedBy: event.context.parentEventId || null,
    };
  });
  const gaps = new Map<keyof typeof CASE_GAPS, Iterable<string>>(evidenceGaps(evidence, changes, record));
  const add = (code: keyof typeof CASE_GAPS, eventIds: string[]) => eventIds.length && gaps.set(code, eventIds);
  if (!input.selected.length) gaps.set('no_evidence', []);
  add(
    'evidence_unavailable',
    input.selected.map((entry) => entry.eventId).filter((id) => !evidence.events.has(id)),
  );
  add(
    'cause_not_stated',
    facts.filter((fact) => !fact.causedBy).map((fact) => fact.eventId),
  );
  add(
    'cause_not_in_case',
    facts.filter((fact) => fact.causedBy && !evidence.events.has(fact.causedBy)).map((fact) => fact.eventId),
  );
  return {
    audience: 'internal',
    generatedAt: input.now.toISOString(),
    facts,
    gaps: gapList(gaps),
    history,
  };
}

type Withheld = CustomerSummary['review']['valuesWithheld'][number]['reason'];
type CustomerFact = CustomerSummary['customer']['facts'][number];
type Show = CustomerPolicy['actions'][number]['fields'][number]['show'];
const STATUS_TEXT: Record<CustomerFact['status'], string> = {
  confirmed: 'confirmed',
  partly_confirmed: 'partly confirmed',
  recorded: 'recorded, not confirmed',
  did_not_happen: 'did not take effect',
  failed: 'reported as not successful',
};

function statusOf(settlements: ReadonlySet<Settlement>, outcome: string): CustomerFact['status'] {
  if (settlements.has('committed')) return settlements.size === 1 ? 'confirmed' : 'partly_confirmed';
  if (settlements.size && [...settlements].every((entry) => entry === 'not_committed' || entry === 'rolled_back')) return 'did_not_happen';
  return outcome === 'failure' || outcome === 'denied' ? 'failed' : 'recorded';
}

/** A plain number, or the administrator's own word for the value. Any other text from an event returns null. */
function customerValue(value: Side, show: Show): string | null {
  if (value.stated !== 'value' || !('text' in value.value) || value.value.kind === 'json') return null;
  const { text } = value.value;
  if (show === 'number') return /^-?\d{1,30}(?:\.\d{1,30})?$/.test(text) ? text : null;
  return Object.hasOwn(show, text) ? (show[text] ?? null) : null;
}

/** Withheld because the evidence does not settle the value, not because of the policy or another record. */
const UNCERTAIN: readonly Withheld[] = ['record_not_stated', 'several_records', 'conflicting', 'changes_cut', 'value_hidden', 'not_stated'];
/** Whether an event without changes is about a record: the one its commit names, or else one of its targets. */
function isAbout(evidence: Evidence, event: AuditEvent, record: CaseRecordRef): boolean {
  const stated = evidence.facts.filter((fact) => fact.eventId === event.id);
  return (stated.length ? stated.map((fact) => fact.record) : event.targets).some(({ type, id }) => type === record.type && id === record.id);
}
/** The records an event is about, as keys. A change whose record is not settled counts as one more. */
function recordsOf(evidence: Evidence, changes: ReturnType<typeof readChanges>, event: AuditEvent): string[] {
  const key = (record: CaseRecordRef) => JSON.stringify([record.type, record.id]);
  const own = changes.get(event.id) ?? [];
  if (own.length) return own.map(({ owner }) => (owner ? key(owner) : 'not settled'));
  const stated = evidence.facts.filter((fact) => fact.eventId === event.id).map((fact) => fact.record);
  return (stated.length ? stated : event.targets).map(key);
}
/** Why a side has no text for the customer. */
const leftOut = (value: Side): Withheld =>
  value.stated === 'hidden' ? 'value_hidden' : value.stated === 'value' ? 'value_not_allowed' : 'not_stated';
/** The producer says the field had no value, or does not mention one. Nothing is kept from the customer then. */
const isEmpty = (value: Side) => value.stated === 'nothing' || (value.stated === 'value' && value.value.kind === 'not_set');

/**
 * Only an event that staff selected, whose action an administrator allowed, and that is about the case's record is
 * described. Its words are the administrator's labels. A value appears only when the application states that this very
 * change, of this record, committed, and nothing in the case's evidence disagrees.
 */
export function customerSummary(input: SummaryInput, policy: CustomerPolicy): CustomerSummary {
  const { evidence, record } = input;
  const read = readChanges(evidence);
  const disputed = disputedChanges(read);
  const allowed = new Map(policy.actions.map((entry) => [entry.action, entry]));
  const review: CustomerSummary['review'] = { included: [], withheld: [], valuesWithheld: [] };
  const facts: CustomerFact[] = [];
  const order = new Map([...evidence.events.keys()].map((id, index) => [id, index]));
  const selected = [...input.selected].sort((a, b) => (order.get(a.eventId) ?? order.size) - (order.get(b.eventId) ?? order.size));
  const described: { event: AuditEvent; entry: CustomerPolicy['actions'][number]; all: readonly EvidenceChange[]; own: EvidenceChange[] }[] = [];
  for (const { eventId, forCustomer } of selected) {
    const event = evidence.events.get(eventId);
    const entry = event && allowed.get(event.action);
    const all = read.get(eventId) ?? [];
    const own = all.filter((change) => belongsTo(change, record) === 'yes');
    const reason = !forCustomer
      ? 'not_selected'
      : !event
        ? 'unavailable'
        : !entry
          ? 'action_not_allowed'
          : own.length || !record
            ? null
            : all.some((change) => belongsTo(change, record) === 'unclear')
              ? 'record_not_stated'
              : !all.length && isAbout(evidence, event, record)
                ? null
                : 'other_record';
    if (reason || !event || !entry) review.withheld.push({ eventId, reason: reason ?? 'unavailable' });
    else described.push({ event, entry, all, own });
  }
  // Without a record on the case, the reader takes everything described to be about one thing. It has to be.
  const severalRecords = !record && new Set(described.flatMap(({ event }) => recordsOf(evidence, read, event))).size > 1;
  for (const { event, entry, all, own } of described) {
    const eventId = event.id;
    const status = statusOf(settlementsOf(evidence, read, event, record), event.outcome);
    /** Why no part of this change may be shown, or null. */
    const blocked = (change: EvidenceChange): Withheld | null => {
      const owned = belongsTo(change, record);
      if (owned === 'no') return 'other_record';
      if (!change.owner) return 'record_not_stated';
      // The reply names no record, so it could not say which one a value is from.
      if (severalRecords) return 'several_records';
      if (change.settlement === 'conflicting' || disputed.has(change)) return 'conflicting';
      if (change.settlement !== 'committed') return 'not_confirmed';
      return changesCut(event) ? 'changes_cut' : null;
    };
    const changes: CustomerFact['changes'] = [];
    for (const { field, label, show } of entry.fields)
      for (const change of all.filter((item) => item.field === field)) {
        const block = blocked(change);
        const before = customerValue(change.before, show);
        const after = customerValue(change.after, show);
        if (!block && after !== null) changes.push({ label, before, after });
        const withheld =
          block ?? (after === null ? leftOut(change.after) : before === null && !isEmpty(change.before) ? leftOut(change.before) : null);
        if (withheld) review.valuesWithheld.push({ eventId, field, reason: withheld });
      }
    review.included.push(eventId);
    // One commit time for everything described, or the time of the event.
    const times = new Set(
      all.length ? own.map((change) => change.at) : evidence.facts.filter((fact) => fact.eventId === eventId).map((fact) => fact.at),
    );
    const [time] = times;
    const at = status === 'confirmed' && times.size === 1 && time ? new Date(time).toISOString() : event.timestamp;
    facts.push({ at, label: entry.label, status, statusText: STATUS_TEXT[status], changes });
  }
  facts.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

  const withheld = new Set(review.withheld.map((entry) => entry.reason));
  const codes: Record<keyof typeof CUSTOMER_GAPS, boolean> = {
    nothing_to_describe: facts.length === 0,
    not_confirmed: facts.some((fact) => ['recorded', 'failed', 'partly_confirmed'].includes(fact.status)),
    several_records: severalRecords,
    values_left_out: review.valuesWithheld.some(({ reason }) => UNCERTAIN.includes(reason)),
    not_described: [...withheld].some((reason) => reason !== 'unavailable'),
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
