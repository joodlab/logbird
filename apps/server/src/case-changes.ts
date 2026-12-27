import { type AuditEvent, CASE_GAPS, type CaseGap, type CaseRecordRef, type SupportQuestion, TRUNCATED_ATTRIBUTES } from '@logbird/contracts';
import { type Evidence, readSide, sameValue, type Settlement, type Side } from '@logbird/investigation';

/**
 * One change of an event, read on its own. An event can change several records, commit some changes and not others, and
 * hold two changes of one field, so nothing is concluded about "the event's change".
 */
export interface EvidenceChange {
  index: number;
  field: string;
  before: Side;
  after: Side;
  /** The one record this change belongs to. Null when the event does not settle which. */
  owner: CaseRecordRef | null;
  /** The records it may belong to. */
  candidates: readonly CaseRecordRef[];
  /** It may also belong to a record that is not a candidate: the event hides one, or its record list was cut. */
  open: boolean;
  settlement: Settlement;
  version: string | undefined;
  /** When the producer says it settled, in epoch milliseconds. */
  at: number | null;
}
/** The changes of every event in the evidence, by event id. */
type EvidenceChanges = ReadonlyMap<string, readonly EvidenceChange[]>;

const sameRecord = (a: CaseRecordRef, b: CaseRecordRef) => a.type === b.type && a.id === b.id;
/** The event had more changes, or longer field names, than Logbird indexes. What was cut cannot be ruled out. */
export const changesCut = (event: AuditEvent) =>
  Object.hasOwn(event.attributes, TRUNCATED_ATTRIBUTES.changes) || Object.hasOwn(event.attributes, TRUNCATED_ATTRIBUTES.changeFields);

/** The record the event names for a change, as sent: a masked id or one the interpreter refused still counts as named. */
function namedFor(event: AuditEvent, change: AuditEvent['changes'][number]): CaseRecordRef | undefined {
  if (change.record) return change.record;
  const id = event.attributes['metadata.commit.record.id'];
  return id === undefined ? undefined : { type: event.attributes['metadata.commit.record.type'] ?? '', id };
}

export function readChanges(evidence: Evidence): EvidenceChanges {
  const stated = new Map<string, { fact: Evidence['facts'][number]; entry: Evidence['facts'][number]['changes'][number] }[][]>();
  for (const [id, event] of evidence.events)
    stated.set(
      id,
      event.changes.map(() => []),
    );
  for (const fact of evidence.facts) for (const entry of fact.changes) stated.get(fact.eventId)?.[entry.index]?.push({ fact, entry });
  return new Map(
    [...evidence.events].map(([id, event]) => [
      id,
      event.changes.map((change, index): EvidenceChange => {
        const own = stated.get(id)?.[index] ?? [];
        const candidates = own.map(({ fact }) => ({ type: fact.record.type, id: fact.record.id }));
        const [first] = own;
        const [only, ...others] = candidates;
        const named = namedFor(event, change);
        const open = named
          ? !candidates.some((candidate) => sameRecord(candidate, named))
          : !only || Object.hasOwn(event.attributes, TRUNCATED_ATTRIBUTES.targets);
        const settlements = new Set(own.map(({ fact }) => fact.settlement));
        return {
          index,
          field: change.field,
          before: first?.entry.before ?? readSide(change.before, change.beforeKind, false),
          after: first?.entry.after ?? readSide(change.after, change.afterKind, false),
          owner: only && !others.length && !open ? only : null,
          candidates,
          open,
          settlement: first && settlements.size === 1 ? first.fact.settlement : settlements.has('conflicting') ? 'conflicting' : 'unknown',
          version: first?.fact.version,
          at: first?.fact.at ?? null,
        };
      }),
    ]),
  );
}

/** Whether a change belongs to a record. Without a record, every change of the event is meant. */
export function belongsTo(change: EvidenceChange, record: CaseRecordRef | null | undefined): 'yes' | 'no' | 'unclear' {
  if (!record) return 'yes';
  if (change.owner) return sameRecord(change.owner, record) ? 'yes' : 'no';
  return change.open || change.candidates.some((candidate) => sameRecord(candidate, record)) ? 'unclear' : 'no';
}

/** What the application says became of an event's changes to a record. A change it cannot be tied to counts as unknown. */
export function settlementsOf(evidence: Evidence, changes: EvidenceChanges, event: AuditEvent, record: CaseRecordRef | null): Set<Settlement> {
  // Without changes, only a commit statement says anything.
  if (!event.changes.length)
    return new Set(
      evidence.facts.filter((fact) => fact.eventId === event.id && (!record || sameRecord(fact.record, record))).map((fact) => fact.settlement),
    );
  const found = new Set<Settlement>();
  for (const change of changes.get(event.id) ?? []) {
    const owned = belongsTo(change, record);
    if (owned !== 'no') found.add(owned === 'yes' ? change.settlement : 'unknown');
  }
  if (found.size && changesCut(event)) found.add('unknown');
  return found;
}

/* ---- Questions ---- */

type Verdict = 'yes' | 'no' | 'undecided';
/** Every part of one answer has to hold. */
const every = (parts: readonly Verdict[]): Verdict => (parts.includes('no') ? 'no' : parts.includes('undecided') ? 'undecided' : 'yes');

function sideIs(side: Side, sent: AuditEvent['changes'][number], name: 'before' | 'after', asked: string | undefined): Verdict {
  if (asked === undefined) return 'yes';
  // A mask or a copy limit stands where the value was. It is not the value, even when someone asks for that text.
  if (side.stated === 'hidden' || (side.stated === 'nothing' && sent[`${name}Kind`] !== 'absent')) return 'undecided';
  return side.stated !== 'nothing' && sent[name] === asked ? 'yes' : 'no';
}

/** Compares two plain decimals exactly. Null when either is something else, such as `1e3` or `EUR 10`. */
function compareDecimals(a: string, b: string): number | null {
  const parts = [a, b].map((value) => /^(-?)(\d{1,200})(?:\.(\d{1,200}))?$/.exec(value));
  const scale = Math.max(...parts.map((part) => part?.[3]?.length ?? 0));
  const [left, right] = parts.map((part) => (part ? BigInt(`${part[1]}${part[2]}${(part[3] ?? '').padEnd(scale, '0')}`) : null));
  if (left === null || left === undefined || right === null || right === undefined) return null;
  return left < right ? -1 : left > right ? 1 : 0;
}
function movedIn(sent: AuditEvent['changes'][number], direction: 'increased' | 'decreased'): Verdict {
  if (sent.beforeKind === 'absent' || sent.afterKind === 'absent') return 'no';
  const order = compareDecimals(sent.before, sent.after);
  return order === null ? 'undecided' : order === (direction === 'increased' ? -1 : 1) ? 'yes' : 'no';
}

/**
 * Whether one change of an event meets the whole question: its field, both values and the record together. Parts taken
 * from different changes never add up to a yes. Null for a question whose query is already exact.
 */
export function eventMeetsQuestion(question: SupportQuestion, event: AuditEvent, changes: EvidenceChanges): Verdict | null {
  const { record } = question;
  const asksForValue =
    question.id === 'number_changed' || (question.id === 'value_changed' && (question.before !== undefined || question.after !== undefined));
  const asksForRecord = record !== undefined && ['changed', 'automated', 'value_changed', 'number_changed'].includes(question.id);
  if (!asksForValue && !asksForRecord) return null;
  const answers = (changes.get(event.id) ?? []).map((change): Verdict => {
    const sent = event.changes[change.index];
    if (!sent || ('field' in question && change.field !== question.field)) return 'no';
    const owned = belongsTo(change, record);
    const parts: Verdict[] = [owned === 'unclear' ? 'undecided' : owned];
    if (question.id === 'value_changed')
      parts.push(sideIs(change.before, sent, 'before', question.before), sideIs(change.after, sent, 'after', question.after));
    if (question.id === 'number_changed') parts.push(movedIn(sent, question.direction));
    return every(parts);
  });
  if (answers.includes('yes')) return 'yes';
  return answers.includes('undecided') || changesCut(event) ? 'undecided' : 'no';
}

/* ---- What the evidence leaves open ---- */

const disagree = (sides: readonly Side[]) => {
  const [first, ...others] = sides.filter((side) => side.stated !== 'nothing');
  return others.some((side) =>
    first?.stated === 'value' && side.stated === 'value' ? !sameValue(first.value, side.value) : first?.stated !== side.stated,
  );
};

/**
 * Committed changes that do not agree on the values of one version of a record's field. Without a stated version, the
 * changes of one event are compared: none of them can be called the result.
 */
export function disputedChanges(changes: EvidenceChanges): ReadonlySet<EvidenceChange> {
  const groups = new Map<string, EvidenceChange[]>();
  for (const [eventId, list] of changes)
    for (const change of list) {
      if (change.settlement !== 'committed' || !change.owner) continue;
      const moment = change.version === undefined ? { eventId } : { version: change.version };
      const key = JSON.stringify([change.owner.type, change.owner.id, change.field, moment]);
      const group = groups.get(key);
      if (group) group.push(change);
      else groups.set(key, [change]);
    }
  return new Set(
    [...groups.values()].filter((group) => disagree(group.map(({ before }) => before)) || disagree(group.map(({ after }) => after))).flat(),
  );
}

type GapCode = keyof typeof CASE_GAPS;
/** The gaps that events themselves show, about one record or about everything they changed. */
export function evidenceGaps(evidence: Evidence, changes: EvidenceChanges, record: CaseRecordRef | null): Map<GapCode, Set<string>> {
  const disputed = disputedChanges(changes);
  const found = new Map<GapCode, Set<string>>();
  const add = (code: GapCode, eventId: string) => found.set(code, (found.get(code) ?? new Set()).add(eventId));
  for (const issue of evidence.issues) if (issue.kind === 'fact_refused') add('statement_refused', issue.id);
  for (const event of evidence.events.values()) {
    if (changesCut(event)) add('changes_cut', event.id);
    for (const change of changes.get(event.id) ?? []) {
      const owned = belongsTo(change, record);
      if (owned === 'no') {
        add('other_record', event.id);
        continue;
      }
      if (owned === 'unclear' || !change.owner) add('record_not_stated', event.id);
      if (change.settlement === 'unknown') add('commit_not_stated', event.id);
      if (change.settlement === 'conflicting') add('conflicting_statements', event.id);
      if (disputed.has(change)) add('conflicting_values', event.id);
      if (change.before.stated === 'hidden' || change.after.stated === 'hidden') add('value_hidden', event.id);
    }
  }
  return found;
}
/** In the order the codes are declared, so the same evidence always reads the same. */
export const gapList = (found: ReadonlyMap<GapCode, Iterable<string>>): CaseGap[] =>
  (Object.keys(CASE_GAPS) as GapCode[]).flatMap((code) => {
    const eventIds = found.get(code);
    return eventIds ? [{ code, text: CASE_GAPS[code], eventIds: [...eventIds] }] : [];
  });
