import { stringifyEvent } from './event-bounds';
import type { EventInput } from './index';
import type { LogbirdWarning } from './party-warnings';

/** Changes the server indexes per event. Must equal @logbird/contracts EVENT_LIMITS.changes (verified by changes.test.ts). */
export const MAX_CHANGES = 256;
/** Nesting a value is copied to; deeper content is recorded as `"[Truncated]"`. */
const SNAPSHOT_DEPTH = 64;
/**
 * Values copied per call, both records together. Shared references are copied once per place they appear, so a small
 * graph of repeated references can stand for an exponential tree: past this budget the rest is `"[Truncated]"` and the
 * result reports `changes_truncated` with `incomplete: true`.
 */
const MAX_SNAPSHOT_NODES = 100_000;

// Read back by the client when the event is sent, so a cut reaches `onWarning`. Shared across SDK copies.
const truncation = Symbol.for('@logbird/sdk/changes-truncated/v1');

export interface ChangesOptions {
  /**
   * `'whole'` (the default) compares an array as one value and records it whole when anything in it differs;
   * `'index'` compares item by item, as `items.0`, `items.1.price`.
   */
  arrays?: 'whole' | 'index';
  /**
   * Paths to leave out, with everything under them, also inside arrays and values recorded whole. A pattern is a dot
   * path whose segments may be `*` (any one segment, an array index included, or part of one: `*At`) or `**` (any number
   * of segments): `['updatedAt', '*.etag', '**.password', 'lines.*.internalNote']`. An ignored property is never read.
   */
  ignore?: readonly string[];
  /** Only these paths (same patterns as `ignore`) and what is under them are read and compared. `ignore` still applies. */
  only?: readonly string[];
  /** Nesting compared field by field; a deeper object is compared and recorded as one value. Defaults to 5. */
  maxDepth?: number;
  /** At most this many changes, at most 256 (what the server indexes). Defaults to 256. */
  limit?: number;
}

/** One entry of an event's `changes`. */
export type EventChange = NonNullable<EventInput['changes']>[number];

/**
 * Stands for content that could not be copied. A cycle compares equal to a cycle at the same place; content past the
 * copy depth compares by its JSON when that can be computed, and an unreadable value never compares equal.
 */
class Marker {
  constructor(
    readonly text: '[Circular]' | '[Truncated]' | '[Unreadable]',
    readonly fingerprint?: string,
  ) {}
}
const CIRCULAR = new Marker('[Circular]');
/** What `read` returns for a property whose getter threw. */
const UNREADABLE = Symbol('unreadable');
function read(source: object, key: string | number): unknown {
  try {
    return (source as Record<string | number, unknown>)[key];
  } catch {
    return UNREADABLE;
  }
}
type Snapshot = null | boolean | number | string | Marker | Snapshot[] | { [key: string]: Snapshot };

type Pattern = string[];
const compile = (patterns: readonly string[] | undefined): Pattern[] | undefined =>
  Array.isArray(patterns)
    ? patterns.filter((pattern) => typeof pattern === 'string' && pattern !== '').map((pattern) => pattern.split('.'))
    : undefined;

function segmentMatches(pattern: string, segment: string): boolean {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === segment;
  const source = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${source.join('.*')}$`).test(segment);
}

/** Whether the pattern matches the path or one of its ancestors (so everything under a match is covered). */
function coversPath(pattern: Pattern, path: string[], p = 0, s = 0): boolean {
  if (p === pattern.length) return true;
  if (pattern[p] === '**') {
    for (let skip = s; skip <= path.length; skip++) if (coversPath(pattern, path, p + 1, skip)) return true;
    return false;
  }
  if (s === path.length) return false;
  return segmentMatches(pattern[p] as string, path[s] as string) && coversPath(pattern, path, p + 1, s + 1);
}

/** Whether some longer path under `path` could still match the pattern (so the copy must go down). */
function leadsTo(pattern: Pattern, path: string[], p = 0, s = 0): boolean {
  if (s === path.length) return p < pattern.length;
  if (p === pattern.length) return false;
  if (pattern[p] === '**') return true;
  return segmentMatches(pattern[p] as string, path[s] as string) && leadsTo(pattern, path, p + 1, s + 1);
}

const isRecord = (value: Snapshot | undefined): value is { [key: string]: Snapshot } =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Marker);

function equal(a: Snapshot | undefined, b: Snapshot | undefined): boolean {
  if (a === b) return a !== undefined || b === undefined;
  if (a instanceof Marker || b instanceof Marker) {
    // Past the copy depth: equal only when both JSON fingerprints are known and the same.
    return a instanceof Marker && b instanceof Marker && a.fingerprint !== undefined && a.fingerprint === b.fingerprint;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => equal(item, b[index]));
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && equal(a[key], b[key]));
}

/** The JSON value a snapshot stands for: markers become their text. */
function output(value: Snapshot | undefined): unknown {
  if (value instanceof Marker) return value.text;
  if (Array.isArray(value)) return value.map(output);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, output(item)]));
  return value;
}

/**
 * The fields that differ between two versions of a record, ready for an event's `changes`.
 *
 * Both versions are first copied as JSON would see them (`toJSON` applied, so a Date is ISO text and a Decimal its
 * JSON; `undefined`, functions and symbols left out; a BigInt as decimal text), leaving out `ignore`d paths and keeping
 * only `only` paths, without reading what is left out. Plain objects are then compared field by field as dot paths
 * (`address.city`) up to `maxDepth` levels; arrays are compared whole unless `arrays: 'index'`. A field that is only on
 * one side is recorded without `before` (added) or `after` (removed), an empty object or array included. A missing
 * record (`undefined`, `null` or a non-object) counts as empty, so `changesBetween(undefined, created)` lists what was
 * set; an array record is compared by index. A cycle is recorded as `"[Circular]"`, content nested deeper than 64
 * levels as `"[Truncated]"`, and a property whose getter throws as `"[Unreadable]"`; none of them throws.
 *
 * The values are sent like any event field: the client's redaction rules apply when the event is sent. Leave out what
 * must never be stored with `ignore`.
 *
 * At most `limit` (256) changes are returned; when more differ, the event's client reports a `changes_truncated`
 * warning through `onWarning` when the event is sent (keep the returned array as is for that).
 */
export function changesBetween(before: object | null | undefined, after: object | null | undefined, options: ChangesOptions = {}): EventChange[] {
  const byIndex = options.arrays === 'index';
  const maxDepth = Number.isInteger(options.maxDepth) && (options.maxDepth as number) > 0 ? (options.maxDepth as number) : 5;
  const limit = Number.isInteger(options.limit) && (options.limit as number) >= 0 ? Math.min(options.limit as number, MAX_CHANGES) : MAX_CHANGES;
  const ignore = compile(options.ignore) ?? [];
  const only = compile(options.only);
  const changes: EventChange[] = [];
  let count = 0;

  const ignored = (path: string[]) => path.length > 0 && ignore.some((pattern) => coversPath(pattern, path));
  const selected = (path: string[]) => !only || (path.length > 0 && only.some((pattern) => coversPath(pattern, path)));
  const onTheWay = (path: string[]) => only?.some((pattern) => leadsTo(pattern, path)) === true;

  /** A pruned, owned copy of the value at `path`; `undefined` when absent or left out. */
  let nodes = 0;
  let incomplete = false;
  const snapshot = (raw: unknown, path: string[], ancestors: object[], key: string): Snapshot | undefined => {
    if (++nodes > MAX_SNAPSHOT_NODES) {
      incomplete = true;
      // No fingerprint: content past the budget never compares equal, so no change is hidden.
      return new Marker('[Truncated]');
    }
    if (raw === UNREADABLE) return new Marker('[Unreadable]');
    try {
      let value = raw;
      if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
        const toJSON = (value as { toJSON?: unknown }).toJSON;
        if (typeof toJSON === 'function') value = toJSON.call(value, key);
      }
      if (typeof value === 'bigint') value = value.toString();
      if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined;
      if (typeof value === 'number' && !Number.isFinite(value)) value = null;
      if (value === null || typeof value !== 'object') {
        // A leaf on the way to an `only` path is not itself selected.
        return selected(path) ? (value as Snapshot) : undefined;
      }
      if (ancestors.includes(value)) return CIRCULAR;
      if (ancestors.length >= SNAPSHOT_DEPTH) {
        let fingerprint: string | undefined;
        try {
          fingerprint = stringifyEvent(value);
        } catch {
          // Too deep or too large to compare: never equal.
        }
        return new Marker('[Truncated]', fingerprint);
      }
      ancestors.push(value);
      try {
        if (Array.isArray(value)) {
          const out: Snapshot[] = [];
          for (let index = 0; index < value.length; index++) {
            const childPath = [...path, String(index)];
            // A left-out item keeps its place, as null.
            out.push(
              ignored(childPath) || (!selected(childPath) && !onTheWay(childPath))
                ? null
                : (snapshot(read(value, index), childPath, ancestors, String(index)) ?? null),
            );
          }
          return out;
        }
        const out: { [key: string]: Snapshot } = {};
        for (const name of Object.keys(value)) {
          const childPath = [...path, name];
          // Never read a left-out property: its getter does not run.
          if (ignored(childPath) || (!selected(childPath) && !onTheWay(childPath))) continue;
          const item = snapshot(read(value, name), childPath, ancestors, name);
          if (item !== undefined) out[name] = item;
        }
        return out;
      } finally {
        ancestors.pop();
      }
    } catch {
      return new Marker('[Unreadable]');
    }
  };

  const emit = (path: string[], left: Snapshot | undefined, right: Snapshot | undefined) => {
    count++;
    if (changes.length >= limit) return;
    const change: EventChange = { field: path.join('.') };
    if (left !== undefined) change.before = output(left);
    if (right !== undefined) change.after = output(right);
    changes.push(change);
  };
  const container = (value: Snapshot | undefined, root: boolean) => isRecord(value) || ((byIndex || root) && Array.isArray(value));
  const diff = (left: Snapshot | undefined, right: Snapshot | undefined, path: string[]) => {
    const root = path.length === 0;
    const descend =
      (root || path.length < maxDepth) &&
      (container(left, root) || left === undefined) &&
      (container(right, root) || right === undefined) &&
      (left !== undefined || right !== undefined) &&
      // A nested object <-> array change is one whole-value change. The root has no field of its own, so its keys are
      // compared across object and array records (#437): `{ '0': 'old' }` -> `['new']` reports field `0`.
      (root || left === undefined || right === undefined || Array.isArray(left) === Array.isArray(right));
    if (!descend) {
      if (!root && !equal(left, right)) emit(path, left, right);
      return;
    }
    const l = (left ?? (Array.isArray(right) ? [] : {})) as Record<string, Snapshot>;
    const r = (right ?? (Array.isArray(left) ? [] : {})) as Record<string, Snapshot>;
    // An added or removed empty object or array is a change of its own.
    if (!root && (left === undefined || right === undefined) && Object.keys(l).length + Object.keys(r).length === 0) {
      if (selected(path)) emit(path, left, right);
      return;
    }
    const keys = [...Object.keys(l), ...Object.keys(r).filter((key) => !Object.hasOwn(l, key))];
    for (const key of keys) diff(l[key], r[key], [...path, key]);
  };
  const record = (value: unknown) => {
    const copy = snapshot(value, [], [], '');
    // A missing or non-object record counts as empty.
    return copy !== null && typeof copy === 'object' && !(copy instanceof Marker) ? copy : {};
  };
  diff(record(before), record(after), []);
  if (count > changes.length || incomplete) Object.defineProperty(changes, truncation, { value: { count, limit, incomplete } });
  return changes;
}

/** The `changes_truncated` warning for an event whose `changes` came from a cut `changesBetween`, if any. */
export function truncatedChanges(event: EventInput): LogbirdWarning | undefined {
  try {
    const changes = Object.getOwnPropertyDescriptor(event, 'changes')?.value;
    const cut = Array.isArray(changes)
      ? (Reflect.get(changes, truncation) as { count: number; limit: number; incomplete?: boolean } | undefined)
      : undefined;
    if (cut)
      return {
        code: 'changes_truncated',
        field: 'changes',
        count: cut.count,
        limit: cut.limit,
        ...(cut.incomplete ? { incomplete: true as const } : {}),
      };
  } catch {
    // A hostile event is refused elsewhere; no warning.
  }
}
