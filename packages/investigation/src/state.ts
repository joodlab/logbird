import type { HistoryHorizon } from '@logbird/sdk/read';
import {
  type Evidence,
  type EvidenceRef,
  eventRef,
  type Fact,
  type FactChange,
  instant,
  type ReadCoverage,
  type RecordRef,
  sameRecord,
  type Scope,
} from './evidence';
import { sameValue, type Side, type Value } from './values';
import {
  ancestry,
  checkpointRef,
  children,
  committedBy,
  type CompareVersions,
  latest,
  nodeRefs,
  versionBefore,
  type VersionGraph,
  versionGraph,
  type VersionNode,
} from './versions';

/** A time (ISO 8601 with a zone, inclusive), a version, or the newest version the evidence holds. */
export type StateAt = { time: string } | { version: string } | 'latest';

export type Reason =
  /** The producer recorded that the field changed, without its value. */
  | 'value_not_recorded'
  | 'value_kind_unknown'
  /** A version in between does not say that it lists every field it changed. */
  | 'changes_incomplete'
  | 'missing_version'
  /** A change that may have committed names this field, but nothing places it. */
  | 'unplaced_change'
  /** A version that changed this field may or may not have been committed by the time asked for. */
  | 'time_unresolved'
  /** `address` and `address.city` were both recorded; how they combine is not stated. */
  | 'overlapping_field'
  /** The history starts after this field was last set. */
  | 'no_earlier_statement';

export type FieldState = { field: string; evidence: readonly EvidenceRef[] } & (
  | { status: 'known'; value: Value }
  /** Changed, and the producer hid the value. */
  | { status: 'hidden' }
  /** The last value stated, which something since may have replaced. */
  | { status: 'unconfirmed'; lastStated: Value | 'hidden'; reasons: readonly Reason[] }
  /** Statements that cannot both hold. Null where one gives no value. */
  | { status: 'conflicting'; candidates: readonly (Value | 'hidden' | null)[] }
  | { status: 'unknown'; reasons: readonly Reason[] }
);

export type Gap =
  /** No complete read of this record's history is part of the evidence. */
  | { kind: 'record_history_not_read' }
  /** The time asked for lies outside the window that was read. */
  | { kind: 'outside_read_window'; range: { from: string; to: string } }
  /** No creation or complete checkpoint: fields never named since are unknown. */
  | { kind: 'no_starting_point' }
  | { kind: 'missing_version'; version: string; replacedBy: string }
  | { kind: 'version_not_in_evidence'; version: string }
  | { kind: 'version_cycle'; version: string }
  /** Several commits replaced the same version. */
  | { kind: 'concurrent_versions'; versions: readonly string[] }
  /** Separate runs of versions, and nothing that orders them. */
  | { kind: 'unordered_versions'; versions: readonly string[] }
  /** Commit statements for one version disagree. */
  | { kind: 'version_conflict'; version: string }
  | { kind: 'changes_incomplete'; version: string }
  /** A change's `before` is not the value the version it replaced had. */
  | { kind: 'before_mismatch'; version: string; field: string }
  | { kind: 'checkpoint_mismatch'; version: string; field: string; checkpointId: string }
  | { kind: 'update_after_delete'; version: string }
  | { kind: 'time_unresolved'; version: string }
  | { kind: 'unplaced_change'; eventId: string; settlement: Fact['settlement']; mayChangeOtherFields: boolean };

export interface RecordState {
  record: RecordRef;
  at: StateAt;
  scope: Scope;
  knownAt: string | null;
  /**
   * `complete`: every field is known and no gap was found in this evidence. It cannot rule out a commit that never
   * reached Logbird. `partial`: read each field's status. `unknown`: no version could be established.
   */
  status: 'complete' | 'partial' | 'unknown';
  existence: 'exists' | 'deleted' | 'not_created' | 'conflicting' | 'unknown';
  /** Null when no single version could be established. */
  version: string | null;
  /** The versions this state was built from, oldest first; more than one run when versions are concurrent. */
  versions: readonly string[];
  /** Fields the evidence names, by name. */
  fields: readonly FieldState[];
  /** What is known of every field not listed. */
  otherFields: 'not_set' | 'unknown';
  gaps: readonly Gap[];
  /** The commits and checkpoints the state rests on. */
  evidence: readonly EvidenceRef[];
  /** The reads that targeted this record, and how far back the key could see. */
  reads: readonly ReadCoverage[];
  horizon: HistoryHorizon | null;
}

export interface StateOptions {
  /** Orders versions across a gap. Without it, versions separated by a missing one stay unordered. */
  compareVersions?: CompareVersions;
}

interface Working {
  fields: Map<string, FieldState>;
  otherFields: 'not_set' | 'unknown';
  existence: RecordState['existence'];
  gaps: Gap[];
  versions: string[];
  evidence: EvidenceRef[];
}
const nothing = (): Working => ({ fields: new Map(), otherFields: 'unknown', existence: 'unknown', gaps: [], versions: [], evidence: [] });
const NOT_SET: Value = { kind: 'not_set' };

/** The state of a field that may not be listed. */
export function fieldOf(
  state: Pick<Working, 'otherFields'> & { fields: readonly FieldState[]; evidence: readonly EvidenceRef[] },
  field: string,
): FieldState {
  return state.fields.find((entry) => entry.field === field) ?? unlisted(state, field);
}
const unlisted = (state: Pick<Working, 'otherFields' | 'evidence'> | Pick<RecordState, 'otherFields' | 'evidence'>, field: string): FieldState =>
  state.otherFields === 'not_set'
    ? { field, status: 'known', value: NOT_SET, evidence: state.evidence.slice(0, 1) }
    : { field, status: 'unknown', reasons: ['no_earlier_statement'], evidence: [] };

/** Keeps what was last stated, and says why it may no longer hold. */
function doubt(state: FieldState, reason: Reason, evidence: readonly EvidenceRef[]): FieldState {
  const base = { field: state.field, evidence: [...state.evidence, ...evidence] };
  if (state.status === 'conflicting') return { ...state, ...base };
  if (state.status === 'known') return { ...base, status: 'unconfirmed', lastStated: state.value, reasons: [reason] };
  if (state.status === 'hidden') return { ...base, status: 'unconfirmed', lastStated: 'hidden', reasons: [reason] };
  return { ...state, ...base, reasons: [...new Set([...state.reasons, reason])] };
}
function doubtAll(state: Working, reason: Reason, evidence: readonly EvidenceRef[]) {
  for (const [field, value] of state.fields) state.fields.set(field, doubt(value, reason, evidence));
  state.otherFields = 'unknown';
}

const valueOf = (side: Side | undefined): Value | 'hidden' | null =>
  side?.stated === 'value' ? side.value : side?.stated === 'hidden' ? 'hidden' : null;
const agree = (a: Value | 'hidden', b: Value | 'hidden') => (a === 'hidden' || b === 'hidden' ? a === b : sameValue(a, b));

/** One field from every statement made about it: agreement, or a conflict. */
function settle(field: string, sides: readonly (Side | undefined)[], evidence: readonly EvidenceRef[]): FieldState {
  const values = sides.map(valueOf);
  const first = values[0];
  if (first && values.every((value) => value !== null && agree(first, value)))
    return first === 'hidden' ? { field, status: 'hidden', evidence } : { field, status: 'known', value: first, evidence };
  if (values.every((value) => value === null))
    return {
      field,
      status: 'unknown',
      reasons: [sides.some((side) => side?.stated === 'kind_unknown') ? 'value_kind_unknown' : 'value_not_recorded'],
      evidence,
    };
  return { field, status: 'conflicting', candidates: values, evidence };
}

/** The changes a version made, by field, with one entry per commit statement. */
function changesOf(node: VersionNode): Map<string, { fact: Fact; change: FactChange | undefined }[]> {
  const fields = new Set(node.facts.flatMap((fact) => fact.changes.map((change) => change.field)));
  return new Map(
    [...fields].map((field) => [
      field,
      node.facts.flatMap((fact): { fact: Fact; change: FactChange | undefined }[] => {
        const own = fact.changes.filter((change) => change.field === field);
        if (own.length) return own.map((change) => ({ fact, change }));
        // Only a report that lists every change says something by leaving one out.
        return fact.changesComplete ? [{ fact, change: undefined }] : [];
      }),
    ]),
  );
}
/** A stated value after the change shows the record was there, also when the producer does not say what the commit did. */
const leavesRecord = (fact: Fact) =>
  fact.effect === 'update' ||
  (fact.effect === 'unknown' &&
    fact.changes.some(({ after }) => after.stated === 'hidden' || (after.stated === 'value' && after.value.kind !== 'not_set')));
const overlaps = (a: string, b: string) => a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

function applyCommit(state: Working, node: VersionNode, evidence: Evidence) {
  const refs = node.facts.map((fact) => eventRef(evidence, fact.eventId));
  const effects = new Set(node.facts.map((fact) => fact.effect));
  if (effects.size > 1) effects.delete('unknown');
  const effect = effects.size === 1 ? [...effects][0] : undefined;
  const complete = node.facts.every((fact) => fact.changesComplete);
  if (effect === 'create' || effect === 'delete') {
    // Nothing before either one bears on the record from here on.
    state.fields.clear();
    state.gaps = [];
    state.otherFields = effect === 'delete' || complete ? 'not_set' : 'unknown';
    state.existence = effect === 'delete' ? 'deleted' : 'exists';
    if (effect === 'delete') return;
  } else if (state.existence === 'deleted') {
    state.gaps.push({ kind: 'update_after_delete', version: node.version });
    state.existence = 'conflicting';
    state.otherFields = 'unknown';
  } else state.existence = effect && node.facts.some(leavesRecord) ? 'exists' : 'unknown';

  const changes = changesOf(node);
  if (!complete) {
    if (effect !== 'create') doubtAll(state, 'changes_incomplete', refs);
    state.gaps.push({ kind: 'changes_incomplete', version: node.version });
  }
  if (node.conflict) state.gaps.push({ kind: 'version_conflict', version: node.version });
  const before = new Map([...changes.keys()].map((field) => [field, state.fields.get(field) ?? unlisted(state, field)]));
  for (const [field, stated] of changes) {
    const prior = before.get(field);
    const contradicted = stated.some(
      ({ change }) => change?.before.stated === 'value' && prior?.status === 'known' && !sameValue(prior.value, change.before.value),
    );
    if (contradicted) state.gaps.push({ kind: 'before_mismatch', version: node.version, field });
    const sides = stated.map(({ change }) => change?.after);
    const sources = stated.map(({ fact, change }) => eventRef(evidence, fact.eventId, change && { index: change.index, side: 'after' }));
    state.fields.set(field, settle(field, sides, sources));
  }
  for (const field of changes.keys())
    for (const other of state.fields.keys())
      if (overlaps(field, other))
        for (const name of [field, other]) state.fields.set(name, { field: name, status: 'unknown', reasons: ['overlapping_field'], evidence: refs });
}

function applyCheckpoint(state: Working, node: VersionNode, checkpoint: VersionNode['checkpoints'][number]) {
  const evidence = [checkpointRef(checkpoint)];
  if (checkpoint.complete) {
    state.gaps = [];
    state.otherFields = 'not_set';
  }
  if (state.existence === 'deleted') state.gaps.push({ kind: 'update_after_delete', version: node.version });
  state.existence = state.existence === 'deleted' ? 'conflicting' : 'exists';
  const names = new Set([...Object.keys(checkpoint.fields), ...(checkpoint.complete ? state.fields.keys() : [])]);
  for (const field of names) {
    const value = Object.hasOwn(checkpoint.fields, field) ? (checkpoint.fields[field] ?? NOT_SET) : NOT_SET;
    const held = state.fields.get(field);
    // A value the producer hid stays hidden, whatever a checkpoint holds.
    if (held?.status === 'hidden' || (held?.status === 'unconfirmed' && held.lastStated === 'hidden')) continue;
    if (held?.status === 'known' && value !== 'hidden' && !sameValue(held.value, value)) {
      state.gaps.push({ kind: 'checkpoint_mismatch', version: node.version, field, checkpointId: checkpoint.id });
      state.fields.set(field, { field, status: 'conflicting', candidates: [held.value, value], evidence: [...held.evidence, ...evidence] });
    } else state.fields.set(field, value === 'hidden' ? { field, status: 'hidden', evidence } : { field, status: 'known', value, evidence });
  }
}

/** The record at one version, from the oldest linked statement forward. */
function atVersion(evidence: Evidence, graph: VersionGraph, version: string, compare?: CompareVersions): Working {
  const { path, missing, cycle } = ancestry(graph, version);
  const oldest = path[0];
  let state = nothing();
  if (oldest && missing !== null) {
    const earlier = compare && versionBefore(graph, oldest.version, compare);
    if (earlier !== undefined) {
      state = atVersion(evidence, graph, earlier, compare);
      doubtAll(state, 'missing_version', []);
      state.existence = 'unknown';
    }
    state.gaps.push({ kind: 'missing_version', version: missing, replacedBy: oldest.version });
  } else if (cycle) state.gaps.push({ kind: 'version_cycle', version });
  if (state.versions.length === 0) state.gaps.push({ kind: 'no_starting_point' });
  for (const node of path) {
    if (node.facts.length) applyCommit(state, node, evidence);
    for (const checkpoint of node.checkpoints) applyCheckpoint(state, node, checkpoint);
    state.versions.push(node.version);
    state.evidence.push(...nodeRefs(evidence, node));
  }
  fillFromNext(state, evidence, graph, version);
  return state;
}

/**
 * A commit states the value it replaced. The next version's `before` is therefore evidence for this version, and so
 * is a later one's while every version in between lists all its changes. Only fills what nothing else settled.
 */
function fillFromNext(state: Working, evidence: Evidence, graph: VersionGraph, version: string) {
  const changed = new Set<string>();
  const visited = new Set([version]);
  for (let next = children(graph, version); next.length === 1;) {
    const node = next[0] as VersionNode;
    if (visited.has(node.version) || node.conflict || node.facts.some((fact) => fact.effect === 'create')) return;
    visited.add(node.version);
    for (const [field, stated] of changesOf(node)) {
      if (changed.has(field)) continue;
      changed.add(field);
      const held = state.fields.get(field) ?? unlisted(state, field);
      if (held.status !== 'unknown' && held.status !== 'unconfirmed') continue;
      if (held.status === 'unconfirmed' && held.lastStated === 'hidden') continue;
      if (held.reasons.includes('overlapping_field')) continue;
      const sources = stated.map(({ fact, change }) => eventRef(evidence, fact.eventId, change && { index: change.index, side: 'before' }));
      const settled = settle(
        field,
        stated.map(({ change }) => change?.before),
        sources,
      );
      if (settled.status === 'known' || settled.status === 'hidden') state.fields.set(field, settled);
    }
    if (!node.facts.every((fact) => fact.changesComplete)) return;
    next = children(graph, node.version);
  }
}

/** One state from several concurrent versions: a field is known only where all of them agree. */
function merge(states: readonly Working[]): Working {
  const [first = nothing(), ...rest] = states;
  if (!rest.length) return first;
  const names = new Set(states.flatMap((state) => [...state.fields.keys()]));
  const fields = new Map<string, FieldState>();
  for (const field of names) {
    const held = states.map((state) => state.fields.get(field) ?? unlisted(state, field));
    const evidence = unique(held.flatMap((entry) => entry.evidence));
    const [one] = held;
    if (one?.status === 'known' && held.every((entry) => entry.status === 'known' && sameValue(entry.value, one.value)))
      fields.set(field, { ...one, evidence });
    else if (held.every((entry) => entry.status === 'hidden')) fields.set(field, { field, status: 'hidden', evidence });
    else {
      const candidates = held.map((entry) => (entry.status === 'known' ? entry.value : entry.status === 'hidden' ? 'hidden' : null));
      fields.set(field, { field, status: 'conflicting', candidates, evidence });
    }
  }
  return {
    fields,
    otherFields: states.every((state) => state.otherFields === 'not_set') ? 'not_set' : 'unknown',
    existence: states.every((state) => state.existence === first.existence) ? first.existence : 'conflicting',
    gaps: unique(states.flatMap((state) => state.gaps)),
    versions: unique(states.flatMap((state) => state.versions)),
    evidence: unique(states.flatMap((state) => state.evidence)),
  };
}
const unique = <T>(items: readonly T[]): T[] => [...new Map(items.map((item) => [JSON.stringify(item), item])).values()];

/** Changes that may have reached the record after the versions the state rests on. */
function applyDoubts(
  state: Working,
  evidence: Evidence,
  graph: VersionGraph,
  time: number | null,
  included: ReadonlySet<string>,
  uncertain: ReadonlySet<string>,
) {
  const touch = (fields: Iterable<string>, reason: Reason, refs: readonly EvidenceRef[]) => {
    for (const field of fields) state.fields.set(field, doubt(state.fields.get(field) ?? unlisted(state, field), reason, refs));
  };
  for (const version of uncertain) {
    const node = graph.nodes.get(version) as VersionNode;
    const refs = nodeRefs(evidence, node);
    state.gaps.push({ kind: 'time_unresolved', version });
    if (node.facts.some((fact) => !fact.changesComplete || fact.effect !== 'update') || !node.facts.length) {
      doubtAll(state, 'time_unresolved', refs);
      state.existence = node.facts.every(leavesRecord) ? state.existence : 'unknown';
    }
    touch(changesOf(node).keys(), 'time_unresolved', refs);
  }
  for (const fact of graph.unplaced) {
    if (time !== null && fact.at !== null && fact.at > time) continue;
    // Built on a version that was not committed yet at this time, so it came later still.
    if (
      fact.previousVersion !== undefined &&
      graph.nodes.has(fact.previousVersion) &&
      !included.has(fact.previousVersion) &&
      !uncertain.has(fact.previousVersion)
    )
      continue;
    state.gaps.push({ kind: 'unplaced_change', eventId: fact.eventId, settlement: fact.settlement, mayChangeOtherFields: !fact.changesComplete });
    if (!leavesRecord(fact)) state.existence = 'unknown';
    touch(
      fact.changes.map((change) => change.field),
      'unplaced_change',
      [eventRef(evidence, fact.eventId)],
    );
  }
}

/**
 * A record's fields at a time or version, from explicit commit statements and checkpoints only. Every field says how
 * far it is established and by which evidence, and every reason the picture may be incomplete is a gap.
 */
export function reconstruct(evidence: Evidence, record: RecordRef, at: StateAt = 'latest', options: StateOptions = {}): RecordState {
  const graph = versionGraph(evidence, record);
  const compare = options.compareVersions;
  const reads = evidence.reads.filter((read) => read.selector.kind === 'record' && sameRecord(read.selector.record, record));
  const gaps: Gap[] = [];
  let state: Working;
  let tips: string[];
  if (typeof at === 'object' && 'version' in at) {
    tips = graph.nodes.has(at.version) ? [at.version] : [];
    state = tips.length ? atVersion(evidence, graph, at.version, compare) : nothing();
    if (!tips.length) gaps.push({ kind: 'version_not_in_evidence', version: at.version });
  } else {
    const time = at === 'latest' ? null : instant(at.time);
    const { included, uncertain } =
      time === null ? { included: new Set(graph.nodes.keys()), uncertain: new Set<string>() } : committedBy(graph, time);
    tips = latest(graph, included, compare);
    state = merge(tips.map((tip) => atVersion(evidence, graph, tip, compare)));
    if (tips.length > 1) {
      const linked = new Set(tips.map((tip) => ancestry(graph, tip).path[0]?.version));
      gaps.push({ kind: linked.size === 1 ? 'concurrent_versions' : 'unordered_versions', versions: tips });
    }
    if (!tips.length && !uncertain.size) notCreatedYet(state, evidence, graph);
    applyDoubts(state, evidence, graph, time, included, uncertain);
    const windows = reads.flatMap((read) => (read.complete && read.range ? [{ range: read.range, end: time ?? instant(read.readAt) }] : []));
    const covers = ({ range, end }: (typeof windows)[number]) =>
      end < instant(range.to) && (time === null || time >= instant(range.from) || state.existence === 'not_created');
    if (windows[0] && !windows.some(covers)) gaps.push({ kind: 'outside_read_window', range: windows[0].range });
  }
  if (!reads.some((read) => read.complete)) gaps.unshift({ kind: 'record_history_not_read' });
  gaps.push(...state.gaps);
  const fields = [...state.fields.values()].sort((a, b) => (a.field < b.field ? -1 : 1));
  const settled = gaps.length === 0 && state.otherFields === 'not_set' && fields.every((field) => field.status === 'known');
  return {
    record,
    at,
    scope: evidence.scope,
    knownAt: evidence.knownAt,
    status: settled ? 'complete' : tips.length || state.existence !== 'unknown' ? 'partial' : 'unknown',
    existence: state.existence,
    version: tips.length === 1 ? (tips[0] ?? null) : null,
    versions: state.versions,
    fields,
    otherFields: state.otherFields,
    gaps,
    evidence: state.evidence,
    reads,
    horizon: evidence.horizon,
  };
}

/** Every version came later, and the first one is a creation: the record did not exist yet. */
function notCreatedYet(state: Working, evidence: Evidence, graph: VersionGraph) {
  const roots = [...graph.nodes.values()].filter((node) => node.previous === null || !graph.nodes.has(node.previous));
  const [root] = roots;
  if (roots.length !== 1 || !root || root.previous !== null || !root.facts.length || !root.facts.every((fact) => fact.effect === 'create')) return;
  state.existence = 'not_created';
  state.otherFields = 'not_set';
  state.evidence = nodeRefs(evidence, root);
}
