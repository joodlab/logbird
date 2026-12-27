import type { ChangeCommit, ChangeRecord, EventInput } from './index';
import type { LogbirdWarning } from './party-warnings';

/** Changes the server indexes per event. Must equal @logbird/contracts EVENT_LIMITS.changes (verified by changes.test.ts). */
export const MAX_CHANGES = 256;
/** Nesting a value is copied to; deeper content is recorded as `"[Truncated]"` and compared by its JSON. */
const SNAPSHOT_DEPTH = 64;
/** Longest JSON kept to compare content past the copy depth (the client's input limit); longer never compares equal. */
const MAX_FINGERPRINT_LENGTH = 1024 * 1024;
/**
 * Values copied per call, both records together. Shared references are copied once per place they appear, so a small
 * graph of repeated references can stand for an exponential tree: past this budget the rest is `"[Truncated]"` and the
 * result reports `changes_truncated` with `incomplete: true`.
 */
const MAX_SNAPSHOT_NODES = 100_000;

// Read back by the client when the event is sent, so a cut reaches `onWarning`. Shared across SDK copies. On the list and,
// so that a combined list keeps it, on each change. Not enumerable: comparing, copying or serializing a change never shows it.
const truncation = Symbol.for('@logbird/sdk/changes-truncated/v1');
interface Cut {
  count: number;
  limit: number;
  incomplete: boolean;
}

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
  /** The record both versions belong to, stated on every change returned. For events that change several records. */
  record?: ChangeRecord;
  /** What you know about the write that saved `after`, stated on every change returned. */
  commit?: ChangeCommit;
}

/** One entry of an event's `changes`. */
export type EventChange = NonNullable<EventInput['changes']>[number];

/**
 * Stands for content that could not be copied. A cycle compares equal to a cycle, and an unreadable value to an
 * unreadable value, at the same place. Content past the copy depth compares by its JSON when that can be computed.
 */
class Marker {
  constructor(
    readonly text: '[Circular]' | '[Truncated]' | '[Unreadable]',
    readonly fingerprint?: string,
  ) {}
}
const CIRCULAR = new Marker('[Circular]');
const UNREADABLE_VALUE = new Marker('[Unreadable]');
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

/** An own member, so a `__proto__` key reads its value and never the prototype. */
const own = (container: object, key: string): Snapshot | undefined =>
  Object.hasOwn(container, key) ? (container as Record<string, Snapshot>)[key] : undefined;

/**
 * What JSON writes for a value: `toJSON(key)` applied, a BigInt as decimal text, a non-finite number as null, and
 * `undefined` for what JSON leaves out. `key` is what JSON.stringify passes: the property name, an array index as text,
 * `''` for the record itself.
 */
function jsonValue(raw: unknown, key: string): unknown {
  let value = raw;
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') value = toJSON.call(value, key);
    // JSON unboxes primitive wrappers after toJSON, before traversing object properties.
    if (value instanceof Number) value = Number(value);
    else if (value instanceof String) value = String(value);
    else if (value instanceof Boolean) value = Boolean.prototype.valueOf.call(value);
    else if (value instanceof BigInt) value = BigInt.prototype.valueOf.call(value);
  }
  if (typeof value === 'bigint') return value.toString();
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  return value;
}

interface Pattern {
  part: string | RegExp;
  next: Pattern | undefined;
}
type Selection = Set<Pattern> | 'all';
interface Filters {
  ignore: Set<Pattern>;
  only: Selection;
}

function compile(patterns: readonly string[]): Set<Pattern> {
  const result = new Set<Pattern>();
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || !pattern) continue;
    let next: Pattern | undefined;
    for (const part of pattern.split('.').reverse()) {
      if (part === '**' && next?.part === '**') continue;
      const wildcard = part !== '*' && part !== '**' && part.includes('*');
      const matcher = wildcard ? new RegExp('^' + part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*') + '$') : part;
      next = { part: matcher, next };
    }
    if (next) result.add(next);
  }
  return result;
}

/** Carry pattern suffixes down the tree. A globstar can consume this key or let the next part match it. */
function advance(selection: Selection, key: string): Selection {
  if (selection === 'all' || !selection.size) return selection;
  const remaining = new Set<Pattern>();
  for (const pattern of selection) {
    let current = pattern;
    if (pattern.part === '**') {
      if (!pattern.next) return 'all';
      remaining.add(pattern);
      current = pattern.next;
    }
    const { part, next } = current;
    if (part instanceof RegExp ? !part.test(key) : part !== '*' && part !== key) continue;
    if (!next || (next.part === '**' && !next.next)) return 'all';
    remaining.add(next);
  }
  return remaining;
}

function childFilters(filters: Filters, key: string): Filters | undefined {
  if (!filters.ignore.size && filters.only === 'all') return filters;
  const ignore = advance(filters.ignore, key);
  if (ignore === 'all') return undefined;
  const only = advance(filters.only, key);
  if (only === 'all' || only.size) return { ignore, only };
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

/** Comparison fingerprints may cover private data. Keep them local even when the two markers look identical. */
function output(value: Snapshot | undefined, side?: 'before' | 'after'): unknown {
  if (value instanceof Marker) return side && value.fingerprint !== undefined ? `[Truncated ${side}]` : value.text;
  if (Array.isArray(value)) return value.map((item) => output(item, side));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, output(item, side)]));
  return value;
}

/** Whether two output values read the same, so only content recorded as `"[Truncated]"` tells them apart. */
function readsTheSame(left: unknown, right: unknown): boolean {
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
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
 * levels as `"[Truncated]"`, and a property whose getter throws as `"[Unreadable]"`; none of them throws. Deeper content
 * is compared by its JSON, with `ignore` and `only` applied and left-out properties unread; when a change differs only
 * there, the markers read `"[Truncated before]"` and `"[Truncated after]"`. Two unreadable values at the
 * same place compare equal.
 *
 * `toJSON` receives the key JSON.stringify passes: the property name, an array item's index as text, and `''` for each
 * record itself. Sent elsewhere in an event, the same object gets the key it has there (`metadata`, say), never the dot
 * path, so a `toJSON` that depends on its key can give a different value here.
 *
 * The values are sent like any event field: the client's redaction rules apply when the event is sent. Leave out what
 * must never be stored with `ignore`.
 *
 * At most `limit` (256) changes are returned; when more differ, the event's client reports a `changes_truncated`
 * warning through `onWarning` when the event is sent. Combined, filtered or sliced lists keep it, one warning for each
 * cut comparison, as long as they hold a change object it returned.
 */
export function changesBetween(before: object | null | undefined, after: object | null | undefined, options: ChangesOptions = {}): EventChange[] {
  const byIndex = options.arrays === 'index';
  const maxDepth = Number.isInteger(options.maxDepth) && (options.maxDepth as number) > 0 ? (options.maxDepth as number) : 5;
  const limit = Number.isInteger(options.limit) && (options.limit as number) >= 0 ? Math.min(options.limit as number, MAX_CHANGES) : MAX_CHANGES;
  const filters: Filters = {
    ignore: compile(Array.isArray(options.ignore) ? options.ignore : []),
    only: Array.isArray(options.only) ? compile(options.only) : 'all',
  };
  const changes: EventChange[] = [];
  let count = 0;
  let nodes = 0;
  let incomplete = false;

  /**
   * The JSON of content past the copy depth, pruned and marked as a copy would be, so equal JSON means equal content.
   * Iterative, so any depth compares; `undefined` once the copy budget or MAX_FINGERPRINT_LENGTH runs out.
   */
  const fingerprint = (value: object, initial: Filters, ancestors: readonly object[]): string | undefined => {
    interface Frame {
      filters: Filters;
      value: object;
      keys: string[] | undefined;
      index: number;
      first: boolean;
    }
    const frames: Frame[] = [];
    const open = new Set<object>(ancestors);
    const parts: string[] = [];
    let length = 0;
    const write = (text: string) => {
      parts.push(text);
      length += text.length;
      return length <= MAX_FINGERPRINT_LENGTH;
    };
    const enter = (container: object, active: Filters) => {
      open.add(container);
      const keys = Array.isArray(container) ? undefined : Object.keys(container);
      frames.push({ filters: active, value: container, keys, index: 0, first: true });
      return write(keys ? '{' : '[');
    };
    const resolve = (raw: unknown, key: string, active: Filters): unknown => {
      if (raw === UNREADABLE) return UNREADABLE_VALUE;
      try {
        const item = jsonValue(raw, key);
        if (item === null || typeof item !== 'object') return active.only === 'all' ? item : undefined;
        return open.has(item) ? CIRCULAR : item;
      } catch {
        return UNREADABLE_VALUE;
      }
    };
    try {
      if (!enter(value, initial)) return undefined;
      while (frames.length > 0) {
        const frame = frames.at(-1) as Frame;
        if (frame.index >= (frame.keys ?? (frame.value as unknown[])).length) {
          frames.pop();
          open.delete(frame.value);
          if (!write(frame.keys ? '}' : ']')) return undefined;
          continue;
        }
        const key = frame.keys ? (frame.keys[frame.index] as string) : String(frame.index);
        frame.index++;
        const child = childFilters(frame.filters, key);
        let item: unknown;
        if (child) {
          if (++nodes > MAX_SNAPSHOT_NODES) {
            incomplete = true;
            return undefined;
          }
          item = resolve(read(frame.value, key), key, child);
        }
        if (item === undefined && frame.keys) continue;
        const prefix = (frame.first ? '' : ',') + (frame.keys ? `${JSON.stringify(key)}:` : '');
        frame.first = false;
        // Unquoted sentinels cannot collide with a user's literal "[Circular]" or "[Unreadable]" string.
        if (item instanceof Marker) {
          if (!write(prefix + item.text)) return undefined;
          continue;
        }
        if (child && item !== null && typeof item === 'object') {
          if (!(write(prefix) && enter(item, child))) return undefined;
          continue;
        }
        // A left-out array item keeps its place, as null.
        if (!write(prefix + (JSON.stringify(item) ?? 'null'))) return undefined;
      }
      return parts.join('');
    } catch {
      // A hostile container (a throwing proxy): never equal.
      return undefined;
    }
  };

  /** A pruned, owned copy of the value at `path`; `undefined` when absent or left out. */
  const snapshot = (raw: unknown, active: Filters, ancestors: object[], key: string): Snapshot | undefined => {
    if (++nodes > MAX_SNAPSHOT_NODES) {
      incomplete = true;
      // No fingerprint: content past the budget never compares equal, so no change is hidden.
      return new Marker('[Truncated]');
    }
    if (raw === UNREADABLE) return UNREADABLE_VALUE;
    try {
      const value = jsonValue(raw, key);
      if (value === undefined) return undefined;
      if (value === null || typeof value !== 'object') {
        // A leaf on the way to an `only` path is not itself selected.
        return active.only === 'all' ? (value as Snapshot) : undefined;
      }
      if (ancestors.includes(value)) return CIRCULAR;
      if (ancestors.length >= SNAPSHOT_DEPTH) return new Marker('[Truncated]', fingerprint(value, active, ancestors));
      ancestors.push(value);
      try {
        if (Array.isArray(value)) {
          const out: Snapshot[] = [];
          for (let index = 0; index < value.length; index++) {
            const child = childFilters(active, String(index));
            // A left-out item keeps its place, as null.
            out.push(child ? (snapshot(read(value, index), child, ancestors, String(index)) ?? null) : null);
          }
          return out;
        }
        // No prototype, so an own `__proto__` key is kept as a field.
        const out: { [key: string]: Snapshot } = Object.create(null);
        for (const name of Object.keys(value)) {
          const child = childFilters(active, name);
          // Never read a left-out property: its getter does not run.
          if (!child) continue;
          const item = snapshot(read(value, name), child, ancestors, name);
          if (item !== undefined) out[name] = item;
        }
        return out;
      } finally {
        ancestors.pop();
      }
    } catch {
      return UNREADABLE_VALUE;
    }
  };

  const emit = (path: string[], left: Snapshot | undefined, right: Snapshot | undefined) => {
    count++;
    if (changes.length >= limit) return;
    const change: EventChange = { field: path.join('.') };
    let shownBefore = output(left);
    let shownAfter = output(right);
    if (left !== undefined && right !== undefined && readsTheSame(shownBefore, shownAfter)) {
      shownBefore = output(left, 'before');
      shownAfter = output(right, 'after');
    }
    if (left !== undefined) change.before = shownBefore;
    if (right !== undefined) change.after = shownAfter;
    if (options.record) change.record = { ...options.record };
    if (options.commit) change.commit = { ...options.commit };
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
      if (path.reduce<Selection>(advance, filters.only) === 'all') emit(path, left, right);
      return;
    }
    const keys = [...Object.keys(l), ...Object.keys(r).filter((key) => !Object.hasOwn(l, key))];
    for (const key of keys) diff(own(l, key), own(r, key), [...path, key]);
  };
  const record = (value: unknown) => {
    const copy = snapshot(value, filters, [], '');
    // A missing or non-object record counts as empty.
    return copy !== null && typeof copy === 'object' && !(copy instanceof Marker) ? copy : {};
  };
  diff(record(before), record(after), []);
  if (count > changes.length || incomplete) {
    const cut: Cut = { count, limit, incomplete };
    for (const holder of [changes, ...changes]) Object.defineProperty(holder, truncation, { value: cut });
  }
  return changes;
}

/** A `changes_truncated` warning for each cut `changesBetween` whose changes are in the event. */
export function truncatedChanges(event: EventInput): LogbirdWarning[] {
  try {
    const changes: unknown = Object.getOwnPropertyDescriptor(event, 'changes')?.value;
    if (!Array.isArray(changes)) return [];
    const cuts = new Set<Cut>();
    for (const holder of [changes, ...changes]) {
      const cut: Cut | undefined = holder && Object.getOwnPropertyDescriptor(holder, truncation)?.value;
      if (cut) cuts.add(cut);
    }
    return [...cuts].map(({ count, limit, incomplete }) => ({
      code: 'changes_truncated',
      field: 'changes',
      count,
      limit,
      ...(incomplete && { incomplete }),
    }));
  } catch {
    // A hostile event is refused elsewhere; no warning.
    return [];
  }
}
