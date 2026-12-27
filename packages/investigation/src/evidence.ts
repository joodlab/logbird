import type { AuditEvent, HistoryHorizon } from '@logbird/sdk/read';
import { canonical, isHidden, readSide, type Side, type Value } from './values';

export interface RecordRef {
  type: string;
  id: string;
}
/** One tenant in one environment. Record ids are only unique inside it. */
export interface Scope {
  tenant: string;
  environment: string;
}

/**
 * What the producer says became of a change. It is never derived from `outcome`, a timestamp or an action name:
 * `success` is what Logbird stores when no outcome was sent. `conflicting`: its statements cannot all be true. Such a
 * change is never settled, whatever else the evidence holds.
 */
export type Settlement = 'committed' | 'not_committed' | 'rolled_back' | 'unknown' | 'conflicting';

/** What one event states about one record, as the application's event schema defines it. */
export interface ChangeFact {
  record: RecordRef;
  settlement: Settlement;
  /** The statement this fact rests on, for a reader: `metadata.commit`, or the rule of your event schema. Null for none. */
  statedBy: string | null;
  /** When the producer says it settled (or, if it did not commit, when it was tried). Leave out when it does not say. */
  at?: string;
  /** The record version this commit produced. */
  version?: string;
  /** The version it replaced. Leave out for a creation, or when the producer does not say. */
  previousVersion?: string;
  /** What the producer's own system can look the commit up by. One commit id cannot have both committed and not. */
  commitId?: string;
  /** Defaults to `update`. Say `unknown` when the producer does not state it: the record may have been created or deleted. */
  effect?: 'create' | 'update' | 'delete' | 'unknown';
  /** Which entries of the event's `changes` describe this record; `field` renames one to the record's own field. */
  changes: 'all' | readonly { index: number; field?: string }[];
  /** True only when the producer says the list names every field this version changed. Defaults to false. */
  changesComplete?: boolean;
  /** True only when the producer leaves a side out exactly when the field is not set. Defaults to false. */
  omittedMeansNotSet?: boolean;
  /** Texts this producer writes for redacted content, besides the SDKs' `[redacted]` and partial masks. */
  hiddenMarkers?: readonly string[];
}

/**
 * Turns one event into facts: the integration point for a producer's own schema. Return null when the event carries
 * no statement you understand (its changes then stay unsettled), and `[]` when it says nothing about any record.
 */
export type Interpret = (event: AuditEvent) => readonly ChangeFact[] | null;

/** A record's fields at one version, taken by the application from its own store. */
export interface Checkpoint {
  id: string;
  record: RecordRef;
  version: string;
  /** Where it came from, for a reader: a snapshot table, a backup. */
  source: string;
  /** When the store held this version. */
  observedAt: string;
  /** When the checkpoint became available. Defaults to `observedAt`. */
  recordedAt?: string;
  /** Uses the same field names as the producer's `changes`. */
  fields: Readonly<Record<string, Value | 'hidden'>>;
  /** True when a field that is not listed was not set. */
  complete: boolean;
}

export type ReadSelector =
  | { kind: 'record'; record: RecordRef }
  | { kind: 'operation'; operationId: string }
  | { kind: 'children'; parentIds: readonly string[] }
  | { kind: 'event'; eventId: string };
/** One read behind the evidence: what was asked for, over which window, and whether it reached the end. */
export interface ReadCoverage {
  selector: ReadSelector;
  /** `from` inclusive, `to` exclusive, on the event timestamp. Null for a read by id, which has no window. */
  range: { from: string; to: string } | null;
  readAt: string;
  complete: boolean;
  /** Why it is incomplete: an SDK error code or a limit. */
  reason?: string;
}

export type EvidenceRef =
  | { kind: 'event'; eventId: string; timestamp: string; receivedAt: string; change?: { index: number; side: 'before' | 'after' } }
  | { kind: 'checkpoint'; checkpointId: string; source: string; observedAt: string };

export interface EvidenceIssue {
  kind: 'outside_scope' | 'versions_differ' | 'fact_refused' | 'interpreter_failed' | 'statements_conflict' | 'checkpoint_refused';
  /** The event or checkpoint it concerns. */
  id: string;
  detail: string;
}

export interface EvidenceInput {
  scope: Scope;
  events: readonly AuditEvent[];
  interpret: Interpret;
  reads: readonly ReadCoverage[];
  horizon: HistoryHorizon | null;
  /** Ids that could not be read: not stored, or outside the scope. Logbird does not say which. */
  unavailable?: readonly string[];
  checkpoints?: readonly Checkpoint[];
}

/** A change entry of a fact, with both sides read. */
export interface FactChange {
  index: number;
  field: string;
  before: Side;
  after: Side;
}
export interface Fact extends Omit<ChangeFact, 'changes' | 'statedBy' | 'at'> {
  eventId: string;
  /** Null when no interpreter statement covers the event's changes. */
  statedBy: string | null;
  /** Epoch milliseconds. */
  at: number | null;
  effect: 'create' | 'update' | 'delete' | 'unknown';
  changes: readonly FactChange[];
  changesComplete: boolean;
}

export interface Evidence extends Omit<Required<EvidenceInput>, 'events'> {
  /** By id, in display order (timestamp, then id). This order says nothing about cause. */
  events: ReadonlyMap<string, AuditEvent>;
  facts: readonly Fact[];
  issues: readonly EvidenceIssue[];
  /** Set by `evidenceKnownAt`: only what Logbird had received by then. */
  knownAt: string | null;
}

export const sameRecord = (a: RecordRef, b: RecordRef) => a.type === b.type && a.id === b.id;
export const recordKey = (record: RecordRef) => JSON.stringify([record.type, record.id]);

/** Every record an event names: its targets, and the records its changes state. */
export function namedRecords(event: AuditEvent): RecordRef[] {
  const stated = event.changes.flatMap(({ record }) => (record && !isHidden(record.type) && !isHidden(record.id) ? [record] : []));
  const records = [...event.targets, ...stated].map(({ type, id }): RecordRef => ({ type, id }));
  return [...new Map(records.map((record) => [recordKey(record), record])).values()];
}

/** Epoch milliseconds of an ISO 8601 instant with a time zone. */
export function instant(value: string): number {
  const time = /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(time)) throw new TypeError(`Not an ISO 8601 instant with a time zone: ${value}`);
  return time;
}

export function eventRef(evidence: Pick<Evidence, 'events'>, eventId: string, change?: { index: number; side: 'before' | 'after' }): EvidenceRef {
  const event = evidence.events.get(eventId);
  if (!event) throw new RangeError(`Event ${eventId} is not in the evidence`);
  return { kind: 'event', eventId, timestamp: event.timestamp, receivedAt: event.receivedAt, ...(change ? { change } : {}) };
}

/** Logbird indexes at most 256 changes and cuts long field names; it says so on the event. */
const changesWereCut = (event: AuditEvent) =>
  Object.hasOwn(event.attributes, 'logbird.truncated.changes') || Object.hasOwn(event.attributes, 'logbird.truncated.changeFields');

const SETTLEMENTS: readonly unknown[] = ['committed', 'not_committed', 'rolled_back', 'unknown', 'conflicting'] satisfies Settlement[];
const EFFECTS: readonly unknown[] = ['create', 'update', 'delete', 'unknown'];

function toFact(event: AuditEvent, stated: ChangeFact): Fact {
  const refuse = (reason: string): never => {
    throw new TypeError(reason);
  };
  if (!namedRecords(event).some((record) => sameRecord(record, stated.record))) refuse('neither the indexed targets nor a change names this record');
  if (!SETTLEMENTS.includes(stated.settlement)) refuse('unknown settlement');
  const effect = stated.effect ?? 'update';
  if (!EFFECTS.includes(effect)) refuse('unknown effect');
  if (stated.version === '' || stated.previousVersion === '' || stated.commitId === '') refuse('a version or commit id is empty');
  if (stated.version !== undefined && stated.version === stated.previousVersion) refuse('a version replaces itself');
  const chosen = stated.changes === 'all' ? event.changes.map((_, index) => ({ index })) : stated.changes;
  const changes = chosen.map((entry: { index: number; field?: string }): FactChange => {
    const change = event.changes[entry.index] ?? refuse(`the event has no change at index ${entry.index}`);
    // Neither side sent: the producer recorded that the field changed, not its values.
    const omittedMeansNotSet = stated.omittedMeansNotSet === true && !(change.beforeKind === 'absent' && change.afterKind === 'absent');
    return {
      index: entry.index,
      field: entry.field ?? change.field,
      before: readSide(change.before, change.beforeKind, omittedMeansNotSet, stated.hiddenMarkers),
      after: readSide(change.after, change.afterKind, omittedMeansNotSet, stated.hiddenMarkers),
    };
  });
  return {
    ...stated,
    eventId: event.id,
    at: stated.at === undefined ? null : instant(stated.at),
    effect,
    changes,
    changesComplete: stated.changesComplete === true && !changesWereCut(event),
  };
}

/** The event's changes with nothing settled: they may or may not have reached any record it names. */
const unsettled = (event: AuditEvent): Fact[] =>
  event.changes.length === 0
    ? []
    : namedRecords(event).map((record) => toFact(event, { record, settlement: 'unknown', statedBy: null, changes: 'all' }));

/**
 * One commit either happened or did not. Where events of one source say both of one commit id, none of those statements
 * can be relied on. Ids of different sources are not compared: two databases can use the same one.
 */
function disputeCommits(facts: readonly Fact[], events: ReadonlyMap<string, AuditEvent>): Fact[] {
  const keyOf = (fact: Fact) => JSON.stringify([events.get(fact.eventId)?.source ?? null, fact.commitId]);
  const happened = (fact: Fact) =>
    fact.commitId === undefined || fact.settlement === 'unknown' || fact.settlement === 'conflicting' ? null : fact.settlement === 'committed';
  const answers = new Map<string, Set<boolean>>();
  for (const fact of facts) {
    const answer = happened(fact);
    if (answer !== null) answers.set(keyOf(fact), (answers.get(keyOf(fact)) ?? new Set()).add(answer));
  }
  return facts.map((fact) => (happened(fact) !== null && answers.get(keyOf(fact))?.size === 2 ? { ...fact, settlement: 'conflicting' } : fact));
}

/**
 * Checks events, reads and checkpoints against one scope and turns the events into facts. Pure: it reads nothing.
 * Whatever it refuses is listed in `issues`, never dropped silently.
 */
export function createEvidence(input: EvidenceInput): Evidence {
  return build(input, null, []);
}

function build(input: EvidenceInput, knownAt: string | null, earlier: readonly EvidenceIssue[]): Evidence {
  const { scope } = input;
  if (!scope.tenant || !scope.environment) throw new TypeError('An investigation needs one tenant and one environment');
  const issues = [...earlier];
  const byId = new Map<string, AuditEvent>();
  const ambiguous = new Set(earlier.filter((issue) => issue.kind === 'versions_differ').map((issue) => issue.id));
  let project: string | undefined;
  for (const event of input.events) {
    project ??= event.projectId;
    if (event.projectId !== project || event.tenant?.id !== scope.tenant || event.environment !== scope.environment) {
      // Only the id: the content belongs to another tenant or environment.
      issues.push({ kind: 'outside_scope', id: event.id, detail: 'left out: another project, tenant or environment' });
      continue;
    }
    const held = byId.get(event.id);
    if (!held) byId.set(event.id, event);
    else if (!ambiguous.has(event.id) && canonical(held) !== canonical(event)) {
      ambiguous.add(event.id);
      issues.push({ kind: 'versions_differ', id: event.id, detail: 'the id is stored with different contents; its changes stay unsettled' });
    }
  }
  const events = new Map(
    [...byId.values()].sort((a, b) => (a.timestamp + a.id < b.timestamp + b.id ? -1 : 1)).map((event): [string, AuditEvent] => [event.id, event]),
  );

  const read: Fact[] = [];
  for (const event of events.values()) {
    if (ambiguous.has(event.id)) {
      read.push(...unsettled(event));
      continue;
    }
    let stated: readonly ChangeFact[] | null = null;
    try {
      stated = input.interpret(event);
    } catch (error) {
      issues.push({ kind: 'interpreter_failed', id: event.id, detail: error instanceof Error ? error.name : 'threw' });
    }
    if (stated === null) {
      read.push(...unsettled(event));
      continue;
    }
    try {
      read.push(...stated.map((fact) => toFact(event, fact)));
    } catch (error) {
      issues.push({ kind: 'fact_refused', id: event.id, detail: error instanceof Error ? error.message : 'invalid' });
      read.push(...unsettled(event));
    }
  }

  const facts = disputeCommits(read, events);
  for (const id of new Set(facts.flatMap((fact) => (fact.settlement === 'conflicting' ? [fact.eventId] : []))))
    issues.push({ kind: 'statements_conflict', id, detail: 'statements about one change or one commit cannot all be true; none of them is used' });

  const checkpoints = (input.checkpoints ?? []).filter((checkpoint) => {
    try {
      instant(checkpoint.observedAt);
      if (checkpoint.recordedAt !== undefined) instant(checkpoint.recordedAt);
      if (!checkpoint.version) throw new TypeError('a checkpoint needs the version it holds');
      return true;
    } catch (error) {
      issues.push({ kind: 'checkpoint_refused', id: checkpoint.id, detail: (error as Error).message });
      return false;
    }
  });
  return { ...input, unavailable: input.unavailable ?? [], checkpoints, events, facts, issues, knownAt };
}

/**
 * The same evidence as it stood at `time`: events by `receivedAt`, checkpoints by when they became available. Compare
 * a reconstruction from both to see what late arrivals changed. Receipt times are not a strict sequence (an event
 * recovered after a storage failure keeps its original one), so this is the stored receipt time and nothing more.
 */
export function evidenceKnownAt(evidence: Evidence, time: string): Evidence {
  const limit = instant(time);
  return build(
    {
      ...evidence,
      events: [...evidence.events.values()].filter((event) => instant(event.receivedAt) <= limit),
      checkpoints: evidence.checkpoints.filter((checkpoint) => instant(checkpoint.recordedAt ?? checkpoint.observedAt) <= limit),
    },
    time,
    // Found while merging the reads, so the merged events no longer show them.
    evidence.issues.filter((issue) => issue.kind === 'versions_differ' || issue.kind === 'outside_scope'),
  );
}
