import {
  type Checkpoint,
  type Evidence,
  type EvidenceRef,
  eventRef,
  type Fact,
  type FactChange,
  instant,
  type RecordRef,
  sameRecord,
} from './evidence';
import { sameValue, type Side } from './values';

/** Orders two versions of one record, negative when `a` came first. Only the application knows its version scheme. */
export type CompareVersions = (a: string, b: string) => number;

/** One version of a record that a commit statement or a checkpoint names. */
export interface VersionNode {
  version: string;
  /** Null for a creation, and when no commit says what this version replaced. */
  previous: string | null;
  /** Every commit statement for this version. More than one is a repeated report, or a conflict. */
  facts: readonly Fact[];
  /** True when those statements do not agree. */
  conflict: boolean;
  checkpoints: readonly Checkpoint[];
}
export interface VersionGraph {
  nodes: ReadonlyMap<string, VersionNode>;
  /** Changes that could have reached the record but name no version that would place them. */
  unplaced: readonly Fact[];
}

const sameSide = (a: Side, b: Side) => (a.stated === 'value' && b.stated === 'value' ? sameValue(a.value, b.value) : a.stated === b.stated);
const sameChange = (a: FactChange, b: FactChange) => a.field === b.field && sameSide(a.before, b.before) && sameSide(a.after, b.after);
/** Null for a stated creation, undefined when the statement does not say what the version replaced. */
const replaced = (fact: Fact) => fact.previousVersion ?? (fact.effect === 'create' ? null : undefined);
const statedEffect = (fact: Fact) => (fact.effect === 'unknown' ? undefined : fact.effect);
const differ = (a: string | null | undefined, b: string | null | undefined) => a !== undefined && b !== undefined && a !== b;
/**
 * Whether two reports of one version cannot both be true. A retry repeats everything but the event id, and separate
 * reports can each state a part: what one leaves out contradicts the other only when it claims to list every change.
 */
function contradict(a: Fact, b: Fact): boolean {
  const against = (one: Fact, other: Fact) =>
    other.changes.some((change) => {
      const own = one.changes.filter(({ field }) => field === change.field);
      return own.length ? !own.some((entry) => sameChange(entry, change)) : one.changesComplete;
    });
  return (
    differ(a.commitId, b.commitId) || differ(statedEffect(a), statedEffect(b)) || differ(replaced(a), replaced(b)) || against(a, b) || against(b, a)
  );
}

export function versionGraph(evidence: Evidence, record: RecordRef): VersionGraph {
  const facts = evidence.facts.filter((fact) => sameRecord(fact.record, record));
  const committed = new Map<string, Fact[]>();
  for (const fact of facts) {
    if (fact.settlement !== 'committed' || fact.version === undefined) continue;
    committed.set(fact.version, [...(committed.get(fact.version) ?? []), fact]);
  }
  const checkpoints = evidence.checkpoints.filter((checkpoint) => sameRecord(checkpoint.record, record));
  const nodes = new Map<string, VersionNode>();
  for (const version of new Set([...committed.keys(), ...checkpoints.map((checkpoint) => checkpoint.version)])) {
    const reports = committed.get(version) ?? [];
    const previous = new Set(reports.map(replaced).filter((stated) => stated !== undefined));
    nodes.set(version, {
      version,
      previous: previous.size === 1 ? ([...previous][0] ?? null) : null,
      facts: reports,
      conflict: reports.some((fact, index) => reports.slice(index + 1).some((other) => contradict(fact, other))),
      checkpoints: checkpoints.filter((checkpoint) => checkpoint.version === version),
    });
  }
  // An unknown attempt at a version is settled by a commit statement for that version that lists the same changes.
  const confirmed = (fact: Fact) => {
    const reports = committed.get(fact.version ?? '')?.filter((report) => !differ(report.commitId, fact.commitId)) ?? [];
    return reports.length > 0 && fact.changes.every((change) => reports.some((report) => report.changes.some((other) => sameChange(other, change))));
  };
  const unplaced = facts.filter(
    (fact) =>
      fact.settlement === 'conflicting' ||
      (fact.settlement === 'unknown' && !confirmed(fact)) ||
      (fact.settlement === 'committed' && fact.version === undefined),
  );
  return { nodes, unplaced };
}

export const children = (graph: VersionGraph, version: string) => [...graph.nodes.values()].filter((node) => node.previous === version);

/** The version and everything it was built on, oldest first, as far as the stated links reach. */
export function ancestry(graph: VersionGraph, version: string): { path: VersionNode[]; missing: string | null; cycle: boolean } {
  const path: VersionNode[] = [];
  const visited = new Set<string>();
  let next: string | null = version;
  while (next !== null) {
    if (visited.has(next)) return { path: path.reverse(), missing: null, cycle: true };
    const node = graph.nodes.get(next);
    if (!node) return { path: path.reverse(), missing: next, cycle: false };
    visited.add(next);
    path.push(node);
    next = node.previous;
  }
  return { path: path.reverse(), missing: null, cycle: false };
}

/**
 * Which versions had been committed by `time`. A commit's own stated time places it; the stated links place its
 * neighbours (what an included version was built on is included too). Without either, or when times and links
 * contradict each other, the version is `uncertain`. The event timestamp is never used: it is not a commit time.
 */
export function committedBy(graph: VersionGraph, time: number): { included: Set<string>; uncertain: Set<string> } {
  const included = new Set<string>();
  const excluded = new Set<string>();
  const spread = (start: string, into: Set<string>, step: (version: string) => string[]) => {
    const queue = [start];
    for (let version = queue.pop(); version !== undefined; version = queue.pop()) {
      if (into.has(version)) continue;
      into.add(version);
      queue.push(...step(version));
    }
  };
  for (const node of graph.nodes.values()) {
    const times = new Set(node.facts.flatMap((fact) => (fact.at === null ? [] : [fact.at])));
    const at = times.size === 1 ? [...times][0] : null;
    // A checkpoint seen by then proves the version existed; one seen later proves nothing about then.
    const seen = node.checkpoints.some((checkpoint) => instant(checkpoint.observedAt) <= time);
    if (seen || (typeof at === 'number' && at <= time)) {
      spread(node.version, included, (version) => {
        const previous = graph.nodes.get(version)?.previous;
        return previous && graph.nodes.has(previous) ? [previous] : [];
      });
    }
    if (typeof at === 'number' && at > time) spread(node.version, excluded, (version) => children(graph, version).map((child) => child.version));
  }
  const uncertain = new Set([...graph.nodes.keys()].filter((version) => included.has(version) === excluded.has(version)));
  for (const version of uncertain) included.delete(version);
  return { included, uncertain };
}

/**
 * The versions nothing in `included` replaced. One means the record's version is settled. Several mean a fork, or
 * separate runs of versions with a gap between them, which only `compare` can put in order.
 */
export function latest(graph: VersionGraph, included: ReadonlySet<string>, compare?: CompareVersions): string[] {
  const tips = [...included].filter((version) => !children(graph, version).some((child) => included.has(child.version)));
  if (tips.length < 2 || !compare) return tips;
  const runs = new Map<string, { oldest: string; tips: string[] }>();
  for (const tip of tips) {
    const oldest = ancestry(graph, tip).path[0]?.version ?? tip;
    runs.set(oldest, { oldest, tips: [...(runs.get(oldest)?.tips ?? []), tip] });
  }
  const list = [...runs.values()];
  const last = list.find((run) => list.every((other) => other === run || other.tips.every((tip) => compare(tip, run.oldest) < 0)));
  return last?.tips ?? tips;
}

/** The newest known version before a run whose predecessor is missing. Undefined when that is not one version. */
export function versionBefore(graph: VersionGraph, oldest: string, compare: CompareVersions): string | undefined {
  const earlier = new Set([...graph.nodes.keys()].filter((version) => compare(version, oldest) < 0 && compare(oldest, version) > 0));
  const tips = latest(graph, earlier, compare);
  return tips.length === 1 ? tips[0] : undefined;
}

export const nodeRefs = (evidence: Evidence, node: VersionNode): EvidenceRef[] => [
  ...node.facts.map((fact) => eventRef(evidence, fact.eventId)),
  ...node.checkpoints.map(checkpointRef),
];
export const checkpointRef = (checkpoint: Checkpoint): EvidenceRef => ({
  kind: 'checkpoint',
  checkpointId: checkpoint.id,
  source: checkpoint.source,
  observedAt: checkpoint.observedAt,
});
