import { type AuditEvent, type ChangeCommitState, isRawJson, parseJsonExact, TRUNCATED_ATTRIBUTES } from '@logbird/contracts';
import { infiniteQueryOptions } from '@tanstack/react-query';
import { withPresence } from '@/lib/presence-filter';
import { resolveRange } from '@/lib/range';
import { api } from './client';
import { keys, shouldRetry } from './queries';

/**
 * A record's changes, read from its events, and what they state about each field at a moment.
 *
 * Nothing here is derived from `outcome`, an action name or the event's targets: a change counts for the record only as
 * far as the change itself says (docs/reading-history.md, "Which record a change belongs to"). Moments are event times.
 * An event time is when the producer says the action happened, not when a write was saved, so every value is "the last
 * one recorded", never the record's state.
 */

export interface RecordRef {
  type: string;
  id: string;
}

type EventChange = AuditEvent['changes'][number];

export interface RecordChange {
  event: AuditEvent;
  /** Position in the event's `changes`. */
  index: number;
  change: EventChange;
  /** The event time, epoch milliseconds. */
  at: number;
  /**
   * `stated`: the change names this record. `only_record`: it names none, and this is the only record the event names.
   * `not_stated`: it names none and the event names other records too, so it may belong to one of them.
   */
  attribution: 'stated' | 'only_record' | 'not_stated';
  commit: ChangeCommitState | 'not_stated';
}

const PAGE_SIZE = 200;

/**
 * The record's events that carry changes, newest first. Every page reads the window the first page stated: a relative
 * range ends at "now", which moves between pages.
 */
export const recordChangesQuery = (projectId: string, range: string, recordQuery: string) =>
  infiniteQueryOptions({
    queryKey: [...keys.project(projectId), 'record-changes', range, recordQuery] as const,
    queryFn: ({ pageParam, signal }) => {
      const window = pageParam.window ?? resolveRange(range);
      return api.events.search(
        projectId,
        { from: window.from, to: window.to, q: withPresence(recordQuery, 'changes.field'), cursor: pageParam.cursor, limit: PAGE_SIZE },
        signal,
      );
    },
    initialPageParam: {} as { cursor?: string; window?: { from: string; to: string } },
    getNextPageParam: (last, _pages, lastParam) =>
      last.nextCursor ? { cursor: last.nextCursor, window: last.range ?? lastParam.window } : undefined,
    retry: shouldRetry,
  });

const sameRecord = (a: RecordRef, b: RecordRef) => a.type === b.type && a.id === b.id;

/**
 * The changes that may belong to the record, oldest first. A change that names another record is left out. Events are
 * taken once each, in the order search returns them (time, then id); changes keep their order in the event.
 */
export function recordChanges(events: readonly AuditEvent[], record: RecordRef): RecordChange[] {
  const seen = new Set<string>();
  const out: RecordChange[] = [];
  for (const event of events) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    // Targets past the indexed limit are not listed: the event named more records than it shows.
    const namesOthers =
      event.targets.some((target) => !sameRecord(target, record)) ||
      event.changes.some((change) => change.record && !sameRecord(change.record, record)) ||
      Object.hasOwn(event.attributes, TRUNCATED_ATTRIBUTES.targets);
    event.changes.forEach((change, index) => {
      if (change.record && !sameRecord(change.record, record)) return;
      out.push({
        event,
        index,
        change,
        at: Date.parse(event.timestamp),
        attribution: change.record ? 'stated' : namesOthers ? 'not_stated' : 'only_record',
        commit: change.commit?.state ?? 'not_stated',
      });
    });
  }
  return out.sort((a, b) => a.at - b.at || (a.event.id < b.event.id ? -1 : a.event.id > b.event.id ? 1 : a.index - b.index));
}

/**
 * The tenants and environments the events belong to. A record id is only unique inside one of each. An event without a
 * tenant names none, so it does not count as another one.
 */
export function historyScopes(events: readonly AuditEvent[]): { tenants: string[]; environments: string[] } {
  return {
    tenants: [...new Set(events.flatMap((event) => (event.tenant?.id ? [event.tenant.id] : [])))],
    environments: [...new Set(events.map((event) => event.environment))],
  };
}

/** Events whose list of changes was cut when they were stored: fields they changed may be missing here. */
export const cutEvents = (events: readonly AuditEvent[]) => events.filter((event) => Object.hasOwn(event.attributes, TRUNCATED_ATTRIBUTES.changes));

// The same markers as packages/investigation/src/values.ts, which the console cannot import: `[redacted]`, and the
// partial masks the SDKs write for a card, phone or IBAN (`****1111`), an email (`m***@***.com`) and an IPv4 address.
const MASKED = /\*{4}[A-Za-z0-9]{4}|\*{3}@\*{3}\.|(?:\*{3}\.){3}/;
/** Whether the producer hid the value or a part of it. What is left is not the value the field had. */
export const isHiddenValue = (text: string) => text.includes('[redacted]') || MASKED.test(text);

type SideName = 'before' | 'after';
const sideOf = (change: EventChange, side: SideName) =>
  side === 'before' ? { text: change.before, kind: change.beforeKind } : { text: change.after, kind: change.afterKind };
/** Whether the producer sent that side. Without a kind (events stored before 0.4.1), empty text cannot tell. */
const sent = (change: EventChange, side: SideName) => {
  const { text, kind } = sideOf(change, side);
  return kind === undefined ? text !== '' : kind !== 'absent';
};

function canonicalJson(text: string): string {
  const sorted = (value: unknown): unknown =>
    value !== null && typeof value === 'object' && !isRawJson(value)
      ? Array.isArray(value)
        ? value.map(sorted)
        : Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([key, item]) => [key, sorted(item)]),
          )
      : value;
  try {
    return JSON.stringify(sorted(parseJsonExact(text)));
  } catch {
    return text;
  }
}

type StatedSide = { change: EventChange; side: SideName };

/** Whether two sides hold the same value. Null when a side is hidden: what is left of it is not the value. */
function sameSide(a: StatedSide, b: StatedSide): boolean | null {
  const x = sideOf(a.change, a.side);
  const y = sideOf(b.change, b.side);
  if (isHiddenValue(x.text) || isHiddenValue(y.text)) return null;
  // Events stored without kinds (before 0.4.1) are compared by their text alone.
  if (x.kind !== undefined && y.kind !== undefined && x.kind !== y.kind) return false;
  return x.text === y.text || (x.kind === 'json' && y.kind === 'json' && canonicalJson(x.text) === canonicalJson(y.text));
}

/** The last value recorded for a field at a moment, and the change that states it. */
export interface FieldValue {
  source: RecordChange;
  /** `after` of the last change up to the moment. `before` of the first later change when none came earlier. */
  side: SideName;
}

/**
 * The value a field's changes (oldest first) state at a moment; null for the latest. A change the producer reported as
 * rolled back never applied, so it states nothing. Null when no change says what the field held.
 */
export function valueAt(changes: readonly RecordChange[], at: number | null): FieldValue | null {
  const applied = changes.filter((change) => change.commit !== 'rolled_back');
  const last = applied.findLast((change) => at === null || change.at <= at);
  if (last) return { source: last, side: 'after' };
  const next = applied[0];
  return next && sent(next.change, 'before') ? { source: next, side: 'before' } : null;
}

/** Why a recorded value may not be what the record held. */
export type Doubt = 'record_not_stated' | 'commit_unknown' | 'from_later_change';
export function doubts({ source, side }: FieldValue): Doubt[] {
  return [
    ...(source.attribution === 'not_stated' ? (['record_not_stated'] as const) : []),
    ...(source.commit === 'unknown' ? (['commit_unknown'] as const) : []),
    ...(side === 'before' ? (['from_later_change'] as const) : []),
  ];
}

export interface FieldHistory {
  field: string;
  /** Oldest first. */
  changes: RecordChange[];
  /** The value at `from`. Null without a `from`, or when nothing states it. */
  from: FieldValue | null;
  /** The value at `to`. */
  to: FieldValue | null;
  /** The changes after `from` up to `to`, oldest first, rolled-back ones included. Every change up to `to` without a `from`. */
  between: RecordChange[];
  /** Whether the two values differ. Null without a `from`, or when it cannot be told. */
  differs: boolean | null;
}

/**
 * Each field's history between two moments, the field changed most recently first. `from` null compares nothing; `to`
 * null is the latest. Field names are compared exactly, as they are stored.
 */
export function compareFields(changes: readonly RecordChange[], from: number | null, to: number | null): FieldHistory[] {
  const byField = new Map<string, RecordChange[]>();
  for (const change of changes) {
    const list = byField.get(change.change.field);
    if (list) list.push(change);
    else byField.set(change.change.field, [change]);
  }
  return [...byField]
    .map(([field, list]) => {
      const start = from === null ? null : valueAt(list, from);
      const end = valueAt(list, to);
      const same = start && end ? sameSide({ change: start.source.change, side: start.side }, { change: end.source.change, side: end.side }) : null;
      return {
        field,
        changes: list,
        from: start,
        to: end,
        between: list.filter((change) => (from === null || change.at > from) && (to === null || change.at <= to)),
        differs: same === null ? null : !same,
      };
    })
    .sort((a, b) => (b.changes.at(-1)?.at ?? 0) - (a.changes.at(-1)?.at ?? 0) || (a.field < b.field ? -1 : 1));
}

/**
 * Whether a change's `before` is the `after` of the change recorded before it on the same field. False means something
 * in between is missing here: a change that was never recorded, one outside what was read, or two writers at once. Null
 * when it cannot be told (the first change, a hidden or missing side).
 */
export function connects(previous: RecordChange | undefined, change: RecordChange): boolean | null {
  if (!previous || previous.commit === 'rolled_back' || change.commit === 'rolled_back') return null;
  if (!sent(previous.change, 'after') || !sent(change.change, 'before')) return null;
  return sameSide({ change: previous.change, side: 'after' }, { change: change.change, side: 'before' });
}

/** The moments the record's values can differ at: each distinct event time, newest first. */
export function changeMoments(changes: readonly RecordChange[]): string[] {
  return [...new Set(changes.map((change) => change.event.timestamp))].sort().reverse();
}

/** `metadata.agent.schema` of an event recorded by `@logbird/agents`. Events with another version are not read as runs. */
const AGENT_SCHEMA = 'logbird.agent.v1';
const attribute = (event: AuditEvent, key: string) => (Object.hasOwn(event.attributes, key) ? event.attributes[key] : undefined);

/** The agent run an event belongs to, as its producer recorded it, or null. */
export function agentRun(event: AuditEvent): { runId: string; agent: string } | null {
  const runId = attribute(event, 'metadata.agent.runId');
  if (attribute(event, 'metadata.agent.schema') !== AGENT_SCHEMA || !runId) return null;
  return { runId, agent: event.executor?.name || event.executor?.id || '' };
}

/** The release the producer says recorded the event (`metadata.deployment.release`), as sent. */
export const releaseOf = (event: AuditEvent) => attribute(event, 'metadata.deployment.release');
