import type { EventInput } from './index';
import type { LogbirdWarning } from './party-warnings';

/** Changes the server indexes per event. Must equal @logbird/contracts EVENT_LIMITS.changes (verified by changes.test.ts). */
export const MAX_CHANGES = 256;
/** A cycle or a value past this nesting is recorded as this text, so a change value always serializes. */
const CIRCULAR = '[Circular]';
const COPY_DEPTH = 64;

// Read back by the client when the event is sent, so a cut reaches `onWarning`. Shared across SDK copies.
const truncation = Symbol.for('@logbird/sdk/changes-truncated/v1');

export interface ChangesOptions {
  /**
   * `'whole'` (the default) compares an array as one value and records it whole when anything in it differs;
   * `'index'` compares item by item, as `items.0`, `items.1.price`.
   */
  arrays?: 'whole' | 'index';
  /**
   * Paths to leave out, with everything under them. A pattern is a dot path whose segments may be `*` (any one segment,
   * or part of one: `*At`) or `**` (any number of segments): `['updatedAt', '*.etag', '**.password']`.
   */
  ignore?: readonly string[];
  /** Only these paths (same patterns as `ignore`) and what is under them are compared. `ignore` still applies. */
  only?: readonly string[];
  /** Nesting compared field by field; a deeper object is compared and recorded as one value. Defaults to 5. */
  maxDepth?: number;
  /** At most this many changes, at most 256 (what the server indexes). Defaults to 256. */
  limit?: number;
}

/** One entry of an event's `changes`. */
export type EventChange = NonNullable<EventInput['changes']>[number];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** The value as the change will record it: a Date as ISO text, a `toJSON` value (Decimal, ObjectId) as its JSON. */
function normalize(value: unknown): unknown {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && !isPlainObject(value)) {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') return toJSON.call(value);
  }
  return value;
}

function equal(rawA: unknown, rawB: unknown, seen: WeakMap<object, WeakSet<object>>): boolean {
  const a = normalize(rawA);
  const b = normalize(rawB);
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && (a as unknown[]).length !== (b as unknown[]).length) return false;
  // A pair already being compared is assumed equal; any real difference shows elsewhere (cycle-safe).
  let pairs = seen.get(a);
  if (pairs?.has(b)) return true;
  if (!pairs) {
    pairs = new WeakSet();
    seen.set(a, pairs);
  }
  pairs.add(b);
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  // As in JSON: a field whose value is undefined (or a function) is absent; an array keeps every index.
  const present = (record: Record<string, unknown>) =>
    Array.isArray(record) ? Object.keys(record) : Object.keys(record).filter((key) => normalize(record[key]) !== undefined);
  const leftKeys = present(left);
  const rightKeys = present(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Object.hasOwn(right, key) && equal(left[key], right[key], seen));
}

/** A JSON-ready snapshot, so a later mutation of the source never changes what is recorded and a cycle never throws. */
function copy(raw: unknown, ancestors: object[] = []): unknown {
  const value = normalize(raw);
  if (value === null || typeof value !== 'object') return value;
  if (ancestors.includes(value) || ancestors.length >= COPY_DEPTH) return CIRCULAR;
  ancestors.push(value);
  try {
    if (Array.isArray(value)) return value.map((item) => copy(item, ancestors) ?? null);
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const item = copy((value as Record<string, unknown>)[key], ancestors);
      if (item !== undefined) out[key] = item;
    }
    return out;
  } finally {
    ancestors.pop();
  }
}

type Pattern = string[];
const compile = (patterns: readonly string[] | undefined): Pattern[] | undefined =>
  patterns?.filter((pattern) => typeof pattern === 'string' && pattern !== '').map((pattern) => pattern.split('.'));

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

/** Whether some longer path under `path` could still match the pattern (so the walk must go down). */
function leadsTo(pattern: Pattern, path: string[], p = 0, s = 0): boolean {
  if (s === path.length) return p < pattern.length;
  if (p === pattern.length) return false;
  if (pattern[p] === '**') return true;
  return segmentMatches(pattern[p] as string, path[s] as string) && leadsTo(pattern, path, p + 1, s + 1);
}

/**
 * The fields that differ between two versions of a record, ready for an event's `changes`.
 *
 * Plain objects are compared field by field as dot paths (`address.city`), up to `maxDepth` levels; arrays are compared
 * whole unless `arrays: 'index'`. Dates compare by time and are recorded as ISO text, values with `toJSON` (a Decimal)
 * by their JSON. A missing or `undefined` field is recorded without `before` (added) or `after` (removed), and a missing
 * record (`undefined` or `null`) counts as empty, so `changesBetween(undefined, created)` lists what was set. Values
 * are copied when you call it; cycles are recorded as `"[Circular]"`.
 *
 * The values are sent like any event field: the client's redaction rules still apply when the event is sent, so
 * a `password` or `token` field is redacted there. Leave out what should not be stored at all with `ignore`.
 *
 * At most `limit` (256) changes are returned; when more differ, the event's client reports a `changes_truncated`
 * warning through `onWarning` when the event is sent (keep the returned array as is for that).
 */
export function changesBetween(before: unknown, after: unknown, options: ChangesOptions = {}): EventChange[] {
  const wholeArrays = options.arrays !== 'index';
  const maxDepth = Number.isInteger(options.maxDepth) && (options.maxDepth as number) > 0 ? (options.maxDepth as number) : 5;
  const limit = Number.isInteger(options.limit) && (options.limit as number) >= 0 ? Math.min(options.limit as number, MAX_CHANGES) : MAX_CHANGES;
  const ignore = compile(options.ignore) ?? [];
  const only = compile(options.only);
  const changes: EventChange[] = [];
  let count = 0;
  const seen = new WeakMap<object, WeakSet<object>>();

  // The records themselves may be class instances (a model object); nested values are walked only when plain.
  const container = (value: unknown, root: boolean) =>
    (root ? value !== null && typeof value === 'object' && !Array.isArray(value) : isPlainObject(value)) || (!wholeArrays && Array.isArray(value));
  const emit = (path: string[], left: unknown, right: unknown) => {
    count++;
    if (changes.length >= limit) return;
    const change: EventChange = { field: path.join('.') };
    const b = copy(left);
    const a = copy(right);
    if (b !== undefined) change.before = b;
    if (a !== undefined) change.after = a;
    changes.push(change);
  };
  const walk = (rawLeft: unknown, rawRight: unknown, path: string[], ancestors: object[]) => {
    if (path.length && ignore.some((pattern) => coversPath(pattern, path))) return;
    const included = !only || (path.length > 0 && only.some((pattern) => coversPath(pattern, path)));
    if (!included && !only.some((pattern) => leadsTo(pattern, path))) return;
    const left = normalize(rawLeft);
    const right = normalize(rawRight);
    const l = left ?? (path.length ? left : {});
    const r = right ?? (path.length ? right : {});
    const descend =
      path.length < maxDepth &&
      (container(l, !path.length) || l === undefined) &&
      (container(r, !path.length) || r === undefined) &&
      (l !== undefined || r !== undefined) &&
      Array.isArray(l ?? r) === Array.isArray(r ?? l) &&
      !ancestors.includes(l as object) &&
      !ancestors.includes(r as object);
    if (!descend) {
      if (included && path.length && !equal(left, right, seen)) emit(path, left, right);
      return;
    }
    const lo = (l ?? (Array.isArray(r) ? [] : {})) as Record<string, unknown>;
    const ro = (r ?? (Array.isArray(l) ? [] : {})) as Record<string, unknown>;
    const keys = [...Object.keys(lo), ...Object.keys(ro).filter((key) => !Object.hasOwn(lo, key))];
    const next = [...ancestors, lo, ro];
    for (const key of keys) walk(lo[key], ro[key], [...path, key], next);
  };
  walk(before, after, [], []);
  if (count > changes.length) Object.defineProperty(changes, truncation, { value: { count, limit } });
  return changes;
}

/** The `changes_truncated` warning for an event whose `changes` came from a cut `changesBetween`, if any. */
export function truncatedChanges(event: EventInput): LogbirdWarning | undefined {
  try {
    const changes = Object.getOwnPropertyDescriptor(event, 'changes')?.value;
    const cut = Array.isArray(changes) ? (Reflect.get(changes, truncation) as { count: number; limit: number } | undefined) : undefined;
    if (cut) return { code: 'changes_truncated', field: 'changes', count: cut.count, limit: cut.limit };
  } catch {
    // A hostile event is refused elsewhere; no warning.
  }
}
