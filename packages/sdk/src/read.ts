import { isExactNumber, isRawJson, parseJsonExact, supportsExactJson } from '@logbird/contracts/json';
import { parseQueryExpression } from '@logbird/contracts/query-syntax';
import { formatChangeTerm, formatRecordTerm, quoteQueryValue } from '@logbird/contracts/record-selector';

import { LogbirdError } from './errors';
import { cancelBody, isRedirect, READ_RESPONSE_BYTES, readJson } from './response';

export { LogbirdError, type LogbirdErrorCode, type LogbirdErrorDetails } from './errors';

/** Structural public read types, checked against contracts in read.test.ts. */
export interface SearchQuery {
  from?: string;
  to?: string;
  q?: string;
  lang?: 'query' | 'sql';
  cursor?: string;
  limit: number;
  order: 'asc' | 'desc';
}
/** The JSON kind sent for a change value, with `absent` for an omitted side. */
export type ChangeValueKind = 'absent' | 'null' | 'string' | 'number' | 'boolean' | 'json';

export interface AuditEvent {
  id: string;
  projectId: string;
  timestamp: string;
  receivedAt: string;
  environment: string;
  action: string;
  category: string;
  outcome: string;
  severity: string;
  description: string;
  actor: { type: string; id: string; name: string; email: string } | null;
  impersonator: { id: string; name: string } | null;
  executor: { type: string; id: string; name: string; jobId: string; attempt: number } | null;
  tenant: { id: string; name: string } | null;
  source: string | null;
  targets: { type: string; id: string; name: string }[];
  changes: {
    field: string;
    before: string;
    after: string;
    /** Omitted when the original kind is unknown. */
    beforeKind?: ChangeValueKind;
    /** Omitted when the original kind is unknown. */
    afterKind?: ChangeValueKind;
    /** The record the source said this change belongs to. Omitted when it named none; never derived from `targets`. */
    record?: { type: string; id: string; version?: string };
    /** What the source stated about the write behind this change. Omitted when it stated nothing; never derived from `outcome`. */
    commit?: { state: 'committed' | 'rolled_back' | 'unknown'; id?: string };
  }[];
  context: {
    operationId: string;
    parentEventId: string;
    requestId: string;
    traceId: string;
    ip: string;
    userAgent: string;
    client?: {
      browser?: { name?: string; version?: string };
      os?: { name?: string; version?: string };
      /** Open category. Known values include desktop, mobile, tablet, tv, bot and unknown. */
      device?: string;
    };
    geo?: { country?: string; region?: string; city?: string };
  };
  attributes: Record<string, string>;
  conformance: number;
  schemaVersion: string;
  sdk: string;
}
export interface SearchResponse {
  data: AuditEvent[];
  nextCursor: string | null;
  total: number;
  /** False when `total` is a lower bound (capped at 10,001, or the count did not finish). */
  totalExact?: boolean;
  /**
   * The time window the server applied: `from` inclusive, `to` exclusive, on `timestamp` (ISO 8601 UTC). Without
   * `from` the server reads at most the 24 hours before `to`, so a short history may just be a short window. Absent
   * from servers older than this field.
   */
  range?: { from: string; to: string };
  tookMs: number;
}

/** One event with its causation context, from `GET /v1/events/{id}`. */
export interface EventDetail {
  event: AuditEvent;
  /** The original document as stored; null under any field mask. */
  payload: unknown;
  /** The nearest ancestors through `context.parentEventId`, furthest first (at most 100). */
  parents: AuditEvent[];
  /** How many events in scope name this one as their parent, including a self-link. */
  childCount: number;
  /** Earliest and latest direct children in scope, excluding self-links. Null for no children, absent on older servers. */
  childFirstAt?: string | null;
  childLastAt?: string | null;
  /** How many events (in the reader's scope) share its `context.operationId`, itself included. */
  operationSize: number;
}

/** A range bound: an ISO 8601 string, a `Date`, or epoch milliseconds. Anything else is refused. */
export type RangeBound = string | Date | number;
/**
 * Pass as a trail's `range` to read the server's default window on purpose: the 24 hours before now. A trail always
 * names its window, because a read without one returns a short history that looks complete.
 */
export const SERVER_DEFAULT_RANGE = 'server-default';
export type ServerDefaultRange = typeof SERVER_DEFAULT_RANGE;
/** What the trail boundary accepts (`snapshotTrail`): `range` may be absent here, for a route that chooses the window. */
export interface TrailInput {
  target?: { type?: string; id: string };
  actor?: string;
  tenant?: string;
  q?: string;
  range?: { from?: RangeBound; to?: RangeBound } | ServerDefaultRange;
  /** `desc` (default) newest first, `asc` oldest first. Events in the same millisecond are ordered by id, not by cause. */
  order?: 'asc' | 'desc';
  limit?: number;
  cursor?: string;
}
/**
 * A trail for `trailQuery`: it names its window. `range` is `{ from, to? }` (`to` defaults to now; `from` inclusive, `to`
 * exclusive, on the event's timestamp), or `SERVER_DEFAULT_RANGE` for the server's default (the 24 hours before now).
 */
export type TrailQuery = Omit<TrailInput, 'range'> & { range: { from: RangeBound; to?: RangeBound } | ServerDefaultRange };
/** A trail after the input boundary: plain, deeply frozen, holding only strings and numbers. */
export type TrailSnapshot = Readonly<{
  target?: Readonly<{ type?: string; id: string }>;
  actor?: string;
  tenant?: string;
  /** Absent when the caller's `q` was absent or blank. */
  q?: string;
  range?: Readonly<{ from?: string; to?: string }> | ServerDefaultRange;
  order?: 'asc' | 'desc';
  limit?: number;
  cursor?: string;
}>;
/** What `readAuditTrail` accepts: a search query whose range bounds may also be `Date`s or epoch milliseconds. */
export type SearchInput = Omit<Partial<SearchQuery>, 'from' | 'to'> & { from?: RangeBound; to?: RangeBound };
/** A search query after the input boundary: plain, frozen, holding only strings and numbers. */
export type SearchSnapshot = Readonly<Partial<SearchQuery>>;

/** What the read helpers throw for input they will not use: a TypeError with a stable `code`. */
export class TrailQueryError extends TypeError {
  readonly code = 'trail_query_invalid';
  constructor(message: string) {
    super(message);
    this.name = 'TrailQueryError';
  }
}
/** True for a TrailQueryError, also one thrown by another copy of this module (checked by its code). */
export function isTrailQueryError(error: unknown): error is TrailQueryError {
  try {
    return error instanceof TrailQueryError || (error instanceof TypeError && (error as { code?: unknown }).code === 'trail_query_invalid');
  } catch {
    return false;
  }
}

// The input boundary (#263). Every public read entry point first copies its input into a plain frozen snapshot of
// primitives, reading each property exactly once; nothing after that point touches the caller's object. A value that
// is not the primitive type its field expects is refused here, never interpreted: no getter, prototype, toJSON,
// toString or Proxy trap of the caller's object runs after the check, so what is checked is what is sent.

const fail = (where: string, message: string): never => {
  throw new TrailQueryError(`${where}: ${message}`);
};
const isObject = (value: unknown): value is object => value !== null && typeof value === 'object';
/**
 * A container the boundary reads fields from: a plain object, a null-prototype object or an ordinary class instance
 * (Vue reactive ones too, whatever their `Symbol.toStringTag`). A container that keeps its entries behind methods or
 * an iterator is refused, judged by what it does rather than where it comes from: anything iterable (an array, Map,
 * Set, URLSearchParams, Headers, FormData) or with a `get` method (any Map-like store, such as a MobX ObservableMap or
 * Node's MIMEParams), any Date-like, and the named platform containers. Reading named fields from one of those would
 * silently drop every bound, selector or `q` (`new URLSearchParams('q=…')` would become a project-wide read).
 */
function isRecord(value: unknown): value is object {
  if (!isObject(value) || Array.isArray(value) || ArrayBuffer.isView(value)) return false;
  for (const key of CONTAINER_METHODS) if (hasMethod(value, key)) return false;
  for (const name of PLATFORM_CONTAINERS) {
    const type = (globalThis as Record<string, unknown>)[name];
    if (typeof type === 'function' && value instanceof type) return false;
  }
  return true;
}
/**
 * Methods that mark a container keeping its entries elsewhere than named properties: sync and async iterators (arrays,
 * Maps, Sets, URLSearchParams, Headers, FormData, streams), `get` (any Map-like store), `getTime` (Date-likes),
 * `getReader` (streams) and `then` (a promise or thenable, from any realm, that was never awaited).
 */
const CONTAINER_METHODS: (string | symbol)[] = [Symbol.iterator, Symbol.asyncIterator, 'get', 'getTime', 'getReader', 'then'];
/** Built-ins with none of those methods that still hold no named fields. */
const PLATFORM_CONTAINERS = [
  'Date',
  'RegExp',
  'Promise',
  'Error',
  'WeakMap',
  'WeakSet',
  'URL',
  'Request',
  'Response',
  'Blob',
  'EventTarget',
  'ReadableStream',
];
/**
 * Whether the object or its prototype chain defines `key` as a function-valued data property. Read through property
 * descriptors, so no accessor of the caller's object runs here (an accessor named `get` is not a method).
 */
function hasMethod(value: object, key: string | symbol): boolean {
  for (let object: object | null = value; object !== null; object = Object.getPrototypeOf(object)) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    // An iterator protocol served by an accessor still marks a container (the accessor is not run); any other accessor
    // (say, a record field named `get`) is not a method.
    if (descriptor && !('value' in descriptor)) return typeof key === 'symbol';
    if (descriptor) return typeof descriptor.value === 'function';
  }
  return false;
}
/** Blank means only whitespace, as JavaScript's `trim()` sees it (the .NET builder uses the same rule). */
const isBlank = (value: string) => value.trim().length === 0;
/**
 * Reads a key once. It is present when its value is defined (a Proxy may serve a value its `has` trap denies) or the
 * key is `in` the object, so a present `undefined` still counts and Vue tracks a key added to reactive options later.
 */
function readOnce(object: object, key: string): { present: boolean; value: unknown } {
  const value = (object as Record<string, unknown>)[key];
  return { present: value !== undefined || key in object, value };
}
/** Every string the boundary accepts is well-formed UTF-16: a lone surrogate becomes U+FFFD in a URL (as in .NET). */
function text(where: string, field: string, value: unknown): string {
  if (typeof value !== 'string') return fail(where, `\`${field}\` must be a string.`);
  if (/[\uD800-\uDFFF]/u.test(value)) return fail(where, `\`${field}\` contains an unpaired UTF-16 surrogate.`);
  return value;
}
const optionalText = (where: string, field: string, value: unknown) => (value === undefined ? undefined : text(where, field, value));
/** A present selector must name something: an absent or blank value would silently widen the read. */
function selector(where: string, field: string, value: unknown): string {
  if (typeof value !== 'string' || isBlank(value))
    return fail(where, `\`${field}\` was given but is empty; pass a value or leave the key out (an empty ${field} would widen the read).`);
  return text(where, field, value);
}
const BOUND_TYPES = 'must be a Date, epoch milliseconds or an ISO 8601 string.';
/**
 * A range bound becomes an ISO 8601 string. A `Date` is read through its internal time value (never its own toJSON or
 * toISOString); a number is whole epoch milliseconds (a fraction would round the bound and widen it); a string is
 * passed as is for the server to validate.
 */
function rangeBound(where: string, field: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    // The server keeps milliseconds: a finer fraction would be truncated, moving a lower bound earlier.
    if (/:\d{2}\.\d{4,}/.test(value)) return fail(where, `\`${field}\` has more than millisecond precision.`);
    return text(where, field, value);
  }
  let time = Number.NaN;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return fail(where, `\`${field}\` must be whole epoch milliseconds.`);
    time = value;
  } else if (isObject(value)) {
    try {
      time = Date.prototype.getTime.call(value);
    } catch {
      return fail(where, `\`${field}\` ${BOUND_TYPES}`);
    }
  } else return fail(where, `\`${field}\` ${BOUND_TYPES}`);
  const date = new Date(time);
  if (!Number.isFinite(date.getTime())) return fail(where, `\`${field}\` is not a valid time.`);
  return date.toISOString();
}
/** An integer, or its decimal digits (how a page size arrives in a URL query). */
function optionalLimit(where: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^\d{1,6}$/.test(value)) return Number(value);
  return fail(where, '`limit` must be an integer.');
}
function optionalChoice<T extends string>(where: string, field: string, value: unknown, choices: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && (choices as readonly string[]).includes(value)) return value as T;
  return fail(where, `\`${field}\` must be one of ${choices.map((choice) => `'${choice}'`).join(', ')}.`);
}
/** Keeps only the defined fields, so the snapshot's own keys are exactly the ones it holds. */
function frozen<T extends object>(fields: T): Readonly<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) out[key] = value;
  return Object.freeze(out) as Readonly<T>;
}

/**
 * A field read once, as the boundary reads any field (own, inherited from a class, or served by a Proxy), except a value
 * that only Object.prototype holds: a window or an order added there must never choose a trail's window for it.
 */
function notFromObjectPrototype(input: object, key: string): unknown {
  for (let object: object | null = input; object !== null; object = Object.getPrototypeOf(object)) {
    if (object === Object.prototype) {
      // Ignored only when Object.prototype itself holds the key: that value is not the caller's.
      if (Object.hasOwn(Object.prototype, key)) return undefined;
      break;
    }
    if (Object.getOwnPropertyDescriptor(object, key)) break;
  }
  return (input as Record<string, unknown>)[key];
}
/** The trail input boundary: the caller's trail as a plain frozen snapshot of primitives, each property read once. */
export function snapshotTrail(input: TrailInput, where = 'trailQuery'): TrailSnapshot {
  if (!isRecord(input)) return fail(where, 'expects an options object.');
  let target: TrailSnapshot['target'];
  const givenTarget = readOnce(input, 'target');
  if (givenTarget.present) {
    const given = givenTarget.value;
    if (!isRecord(given)) return fail(where, '`target` was given but is empty; pass `{ id }` or `{ type, id }`, or leave the key out.');
    const id = selector(where, 'target.id', (given as { id?: unknown }).id);
    const givenType = readOnce(given, 'type');
    // An empty type is a real record type; an undefined one would drop the type and widen to every type with this id.
    if (givenType.present && typeof givenType.value !== 'string')
      return fail(where, '`target.type` was given but is not a string; pass the type or leave the key out.');
    target = Object.freeze(givenType.present ? { type: text(where, 'target.type', givenType.value), id } : { id });
  }
  const givenActor = readOnce(input, 'actor');
  const actor = givenActor.present ? selector(where, 'actor', givenActor.value) : undefined;
  const givenTenant = readOnce(input, 'tenant');
  const tenant = givenTenant.present ? selector(where, 'tenant', givenTenant.value) : undefined;
  const q = optionalText(where, 'q', notFromObjectPrototype(input, 'q'));
  const givenRange: unknown = notFromObjectPrototype(input, 'range');
  let range: TrailSnapshot['range'];
  if (givenRange === SERVER_DEFAULT_RANGE) range = SERVER_DEFAULT_RANGE;
  else if (givenRange !== undefined) {
    if (!isRecord(givenRange)) return fail(where, '`range` must be an object with `from` and/or `to`.');
    const from = rangeBound(where, 'range.from', notFromObjectPrototype(givenRange, 'from'));
    const to = rangeBound(where, 'range.to', notFromObjectPrototype(givenRange, 'to'));
    // A range with neither bound (say `{ start, end }`) would fall back to the server's default window.
    if (from === undefined && to === undefined)
      return fail(where, '`range` was given without `from` or `to`; pass `from` (a trail needs it), or `range: SERVER_DEFAULT_RANGE`.');
    range = frozen({ from, to });
  }
  const order = optionalChoice(where, 'order', notFromObjectPrototype(input, 'order'), ['asc', 'desc'] as const);
  const limit = optionalLimit(where, notFromObjectPrototype(input, 'limit'));
  const cursor = optionalText(where, 'cursor', notFromObjectPrototype(input, 'cursor'));
  return frozen({
    target,
    actor,
    tenant,
    q: q === undefined || isBlank(q) ? undefined : q,
    range,
    order,
    limit,
    cursor: cursor || undefined,
  });
}
/** The fields of a search query in canonical order. */
const SEARCH_FIELDS = ['q', 'lang', 'from', 'to', 'limit', 'cursor', 'order'] as const;
/** The search query boundary: a plain frozen snapshot of the known search fields, each read once; others are dropped. */
export function snapshotSearchQuery(query: SearchInput, where = 'readAuditTrail'): SearchSnapshot {
  if (!isRecord(query)) return fail(where, 'expects a query object.');
  const input = query as Record<string, unknown>;
  // One read per key, in the canonical order.
  const q = optionalText(where, 'q', input.q);
  const lang = optionalChoice(where, 'lang', input.lang, ['query', 'sql'] as const);
  const from = rangeBound(where, 'from', input.from);
  const to = rangeBound(where, 'to', input.to);
  const limit = optionalLimit(where, input.limit);
  const cursor = optionalText(where, 'cursor', input.cursor);
  const order = optionalChoice(where, 'order', input.order, ['asc', 'desc'] as const);
  return frozen({ q, lang, from, to, limit, cursor: cursor || undefined, order });
}
/**
 * The canonical serialisation of a search snapshot without its cursor: two snapshots share a key exactly when they ask
 * for the same events. It is a fixed-order array of strings, numbers and nulls, so two different trails cannot collide.
 */
export function searchKey(snapshot: SearchSnapshot): string {
  return JSON.stringify(SEARCH_FIELDS.filter((field) => field !== 'cursor').map((field) => snapshot[field] ?? null));
}

/**
 * The extra query is wrapped in parentheses and ANDed with the selectors, so it must be one complete expression on its
 * own, checked with the same query parser the server and console use. Otherwise `a) OR (b` would become
 * `(a) OR (b) AND tenant:"…"`, an OR branch outside the tenant (#263).
 */
function assertSelfContained(q: string) {
  try {
    parseQueryExpression(q);
  } catch (cause) {
    fail('trailQuery', `\`q\` is not a complete Logbird query on its own (${cause instanceof Error ? cause.message : 'parse error'}).`);
  }
}
/**
 * A search term for one field and its value together, on the same change:
 * `changeTerm('after', 'status', 'PUBLISHED')` matches events where `status` became `PUBLISHED`. Pass it as `q`,
 * alone or in `trailQuery({ target, q })`. A value that is not a string is matched by its JSON text, as it is stored.
 */
export function changeTerm(side: 'before' | 'after', field: string, value: string | number | boolean | null): string {
  return formatChangeTerm(`change.${side}`, field, typeof value === 'string' ? value : JSON.stringify(value));
}
/**
 * The search query for one record's, actor's or tenant's trail. Throws a TrailQueryError (a TypeError) instead of
 * ever returning a query wider than the caller asked for (#263): a trail needs a target, actor, tenant or non-blank
 * query, and a selector key that is present (own or inherited) must have a value (`tenant: session.tenantId` with no
 * tenant id throws rather than reading the whole project). The input passes the boundary first (`snapshotTrail`).
 *
 * Accepted input: an object (plain, null-prototype, a class instance or a Vue reactive object) whose fields are named
 * properties holding strings, numbers or `Date`s as typed by `TrailQuery`; containers that keep entries elsewhere
 * (iterables, Map-like stores, streams, promises) are not trail inputs.
 */
export function trailQuery(input: TrailQuery): Partial<SearchQuery> {
  const trail = snapshotTrail(input);
  const target = own(trail, 'target');
  const actor = own(trail, 'actor');
  const tenant = own(trail, 'tenant');
  const q = own(trail, 'q');
  if (q !== undefined) assertSelfContained(q);
  if (!target && actor === undefined && tenant === undefined && q === undefined)
    fail('trailQuery', 'a trail needs a target, actor, tenant or query; an empty trail would be the whole project.');
  const terms = [
    q === undefined ? '' : `(${q})`,
    target ? (target.type !== undefined ? formatRecordTerm(target.type, target.id) : `target:${quoteQueryValue(target.id)}`) : '',
    actor === undefined ? '' : `actor:${quoteQueryValue(actor)}`,
    tenant === undefined ? '' : `tenant:${quoteQueryValue(tenant)}`,
  ].filter(Boolean);
  const window = trailWindow(trail);
  // `order` only when the trail gives one, so a caller's own order around the result is not overwritten.
  const order = own(trail, 'order');
  const limit = own(trail, 'limit');
  const cursor = own(trail, 'cursor');
  // A null-prototype result: a field it does not hold can never be read through Object.prototype downstream.
  return Object.assign(Object.create(null) as Partial<SearchQuery>, {
    ...window,
    q: terms.join(' AND '),
    ...(order ? { order } : {}),
    ...(limit === undefined ? {} : { limit }),
    ...(cursor === undefined ? {} : { cursor }),
  });
}
/** A snapshot field the snapshot itself holds: never one inherited through Object.prototype. */
const own = <K extends keyof TrailSnapshot>(trail: TrailSnapshot, key: K): TrailSnapshot[K] | undefined =>
  Object.hasOwn(trail, key) ? trail[key] : undefined;
const NO_WINDOW =
  "without `from` the server reads only the 24 hours before `to`, so the trail would look complete when it is not. Pass `range: { from }` (`to` defaults to now), or `range: SERVER_DEFAULT_RANGE` to read the server's default window on purpose.";
/**
 * The window a trail reads, as search fields. A trail always names one: without `from` the server reads only the 24
 * hours before `to`, and a short history would look complete. `SERVER_DEFAULT_RANGE` asks for that default on purpose
 * (no bounds are sent). Throws a TrailQueryError otherwise.
 */
function trailWindow(trail: TrailSnapshot, where = 'trailQuery'): { from?: string; to?: string } {
  const range = own(trail, 'range');
  if (range === SERVER_DEFAULT_RANGE) return {};
  if (range === undefined) return fail(where, `a trail needs a \`range\`: ${NO_WINDOW}`);
  // The snapshot's range is itself a frozen snapshot of strings: copy its own bounds, nothing else.
  const from = Object.hasOwn(range, 'from') ? range.from : undefined;
  const to = Object.hasOwn(range, 'to') ? range.to : undefined;
  if (from === undefined) return fail(where, `\`range\` has no \`from\`: ${NO_WINDOW}`);
  return to === undefined ? { from } : { from, to };
}

export interface ReadOptions {
  endpoint: string;
  readKey: string;
  fetch?: typeof fetch;
}

const MAX_ABANDONED_READS = 4;
// Distinct fetch transports have independent cleanup limits. All default reads share the built-in transport.
const abandonedReads = new WeakMap<typeof fetch, number>();

function retainRead(fetcher: typeof fetch, work: Promise<unknown>, cleanup: () => Promise<void> | undefined) {
  abandonedReads.set(fetcher, (abandonedReads.get(fetcher) ?? 0) + 1);
  const release = async () => {
    await cleanup();
    const remaining = (abandonedReads.get(fetcher) ?? 1) - 1;
    if (remaining) abandonedReads.set(fetcher, remaining);
    else abandonedReads.delete(fetcher);
  };
  void work.then(release, release);
}

function textFields(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  if (!isObject(value) || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return fields.every((field) => Object.hasOwn(record, field) && typeof record[field] === 'string');
}

const storedEventText = [
  'id',
  'projectId',
  'timestamp',
  'receivedAt',
  'environment',
  'action',
  'category',
  'outcome',
  'severity',
  'description',
  'schemaVersion',
  'sdk',
] as const satisfies readonly (keyof AuditEvent)[];

const valueKinds = new Set<unknown>(['absent', 'null', 'string', 'number', 'boolean', 'json'] satisfies ChangeValueKind[]);

function isStoredChange(change: unknown): boolean {
  if (!textFields(change, ['field', 'before', 'after'])) return false;
  return (
    (change.beforeKind === undefined || valueKinds.has(change.beforeKind)) &&
    (change.afterKind === undefined || valueKinds.has(change.afterKind)) &&
    (change.record === undefined || textFields(change.record, ['type', 'id'])) &&
    (change.commit === undefined || textFields(change.commit, ['state']))
  );
}

function isStoredEvent(value: unknown): boolean {
  if (!textFields(value, storedEventText)) return false;
  const required = ['actor', 'impersonator', 'executor', 'tenant', 'source', 'targets', 'changes', 'context', 'attributes', 'conformance'];
  if (!required.every((field) => Object.hasOwn(value, field))) return false;
  const { actor, impersonator, executor, tenant, source, targets, changes, context, attributes, conformance } = value;
  if (isRawJson(attributes)) return false;
  return (
    (actor === null || textFields(actor, ['type', 'id', 'name', 'email'])) &&
    (impersonator === null || textFields(impersonator, ['id', 'name'])) &&
    (executor === null || (textFields(executor, ['type', 'id', 'name', 'jobId']) && Number.isFinite(executor.attempt))) &&
    (tenant === null || textFields(tenant, ['id', 'name'])) &&
    (source === null || typeof source === 'string') &&
    Array.isArray(targets) &&
    targets.every((target) => textFields(target, ['type', 'id', 'name'])) &&
    Array.isArray(changes) &&
    changes.every(isStoredChange) &&
    textFields(context, ['operationId', 'parentEventId', 'requestId', 'traceId', 'ip', 'userAgent']) &&
    isObject(attributes) &&
    !Array.isArray(attributes) &&
    Object.values(attributes).every((item) => typeof item === 'string') &&
    Number.isFinite(conformance)
  );
}

/**
 * One page of events for an explicit search query. The query passes the boundary first (`snapshotSearchQuery`): only
 * its known fields are sent, each read once. It always needs a non-blank `q`: build it with `trailQuery`, or pass
 * `q: 'timestamp:*'` to read a whole project on purpose.
 */
export async function readAuditTrail(options: ReadOptions, query: SearchInput, signal?: AbortSignal): Promise<SearchResponse> {
  signal?.throwIfAborted();
  if (typeof window !== 'undefined') throw new LogbirdError('read_server_only');
  let snapshot: SearchSnapshot;
  try {
    snapshot = snapshotSearchQuery(query);
  } catch {
    throw new TrailQueryError('readAuditTrail could not use the query options');
  }
  let url: URL;
  try {
    url = new URL(`${options.endpoint.replace(/\/$/, '')}/v1/events`);
  } catch {
    signal?.throwIfAborted();
    throw new LogbirdError('read_request_failed');
  }
  signal?.throwIfAborted();
  for (const field of SEARCH_FIELDS) {
    // Own fields only: nothing added to Object.prototype can join the request.
    const value = Object.hasOwn(snapshot, field) ? snapshot[field] : undefined;
    if (value !== undefined) url.searchParams.set(field, String(value));
  }
  // The last check, on what is about to be sent rather than on what came in (#263): whatever the caller's object was,
  // a request without a non-blank `q` would read the whole project, so it never leaves.
  if (!url.searchParams.get('q')?.trim())
    fail(
      'readAuditTrail',
      "the query has no `q`, so it would read the whole project; build it with trailQuery, or pass `q: 'timestamp:*'` to read the whole project on purpose.",
    );
  return boundedRead(options, url, signal, (value, status) => {
    const result = value as SearchResponse | null;
    if (
      !result ||
      !['data', 'nextCursor', 'total', 'tookMs'].every((field) => Object.hasOwn(result, field)) ||
      !Array.isArray(result.data) ||
      !result.data.every(isStoredEvent) ||
      !(result.nextCursor === null || typeof result.nextCursor === 'string') ||
      !Number.isSafeInteger(result.total) ||
      !Number.isFinite(result.tookMs) ||
      (result.totalExact !== undefined && typeof result.totalExact !== 'boolean')
    )
      throw new LogbirdError('read_invalid_response', { status });
    return result;
  });
}

/**
 * The one bounded read every read helper goes through: no redirect followed with the key, a byte-capped body, a cap on
 * outstanding requests per transport, abort and timeout checks, and stable LogbirdError codes. `accept` checks the
 * parsed answer; `notFound` (when given) is returned for a 404; `parse` replaces JSON.parse for the body text.
 */
async function boundedRead<T>(
  options: ReadOptions,
  url: URL,
  signal: AbortSignal | undefined,
  accept: (value: unknown, status: number) => T,
  notFound?: T,
  parse?: (text: string) => unknown,
): Promise<T> {
  const timeout = AbortSignal.timeout(30_000);
  const controller = new AbortController();
  const readSignal = controller.signal;
  const aborted = () => {
    if (signal?.aborted) throw new DOMException('Logbird read aborted', 'AbortError');
    if (timeout.aborted) throw new LogbirdError('read_timeout');
  };
  let fetcher: typeof fetch;
  let authorization: string;
  try {
    fetcher = options.fetch ?? fetch;
    authorization = `Bearer ${options.readKey}`;
  } catch {
    signal?.throwIfAborted();
    throw new LogbirdError('read_request_failed');
  }
  signal?.throwIfAborted();
  if ((abandonedReads.get(fetcher) ?? 0) >= MAX_ABANDONED_READS) throw new LogbirdError('read_requests_outstanding');
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  timeout.addEventListener('abort', cancel, { once: true });
  let interrupt!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = () => reject(new LogbirdError('read_request_failed'));
  });
  readSignal.addEventListener('abort', interrupt, { once: true });
  let cancellation: Promise<void> | undefined;
  let settled = false;
  const send = async () => {
    let response: Response;
    try {
      response = await fetcher(url, {
        headers: { Authorization: authorization },
        redirect: 'manual',
        signal: readSignal,
      });
    } catch {
      throw new LogbirdError('read_request_failed');
    }
    if (readSignal.aborted) {
      cancellation = cancelBody(response);
      throw new LogbirdError('read_request_failed');
    }
    let status: number;
    let redirected: boolean;
    let ok: boolean;
    try {
      status = response.status;
      redirected = isRedirect(response, status);
      ok = response.ok;
    } catch {
      cancellation = cancelBody(response);
      throw new LogbirdError('read_invalid_response');
    }
    if (notFound !== undefined && status === 404 && !redirected) {
      cancellation = cancelBody(response);
      return notFound;
    }
    if (!ok || redirected) {
      cancellation = cancelBody(response);
      throw new LogbirdError(redirected ? 'read_redirect' : 'read_http_error', { status });
    }
    let value: unknown;
    try {
      value = await readJson(
        response,
        READ_RESPONSE_BYTES,
        readSignal,
        status,
        (completion) => {
          cancellation = completion;
        },
        parse,
      );
    } catch (error) {
      const code = error instanceof LogbirdError ? error.code : undefined;
      throw new LogbirdError(code === 'response_too_large' || code === 'read_inexact_number' ? code : 'read_invalid_response', { status });
    }
    return accept(value, status);
  };
  let work: Promise<T> | undefined;
  try {
    signal?.throwIfAborted();
    work = send().finally(() => {
      settled = true;
    });
    const result = await Promise.race([work, interrupted]);
    aborted();
    return result;
  } catch (error) {
    if (work) aborted();
    throw error;
  } finally {
    if (work && (!settled || cancellation)) retainRead(fetcher, work, () => cancellation);
    signal?.removeEventListener('abort', cancel);
    timeout.removeEventListener('abort', cancel);
    readSignal.removeEventListener('abort', interrupt);
  }
}

/**
 * One event by id, with its causation context: its nearest ancestors (`parents`, furthest first), how many events name
 * it as their parent (`childCount`; list them with `parent:` and the id quoted by the query language rules, over a
 * window that covers them), how many share its operation (`operationSize`, 0 without an operation id), and the original
 * document (`payload`, null under a field mask). No time window applies. Resolves to null for a 404 (an unknown id, or
 * one outside the key's scope). With a project-wide key, `parents`, `childCount` and `operationSize` can include other
 * tenants' events: read a customer's view with a tenant-scoped key.
 *
 * The request goes through the same bounded read as `readAuditTrail` and fails with the same LogbirdError codes. The
 * payload keeps the exact digits of its numbers on runtimes with `JSON.rawJSON` (Node 21 or later); elsewhere a detail
 * holding a number a double cannot keep fails with `read_inexact_number` rather than being rounded.
 */
export async function readAuditEvent(options: ReadOptions, id: string, signal?: AbortSignal): Promise<EventDetail | null> {
  signal?.throwIfAborted();
  if (typeof window !== 'undefined') throw new LogbirdError('read_server_only');
  const eventId = selector('readAuditEvent', 'id', id);
  // A URL path has no spelling for these two ids (`%2E` is a dot segment too): they would address another route.
  if (eventId === '.' || eventId === '..')
    fail('readAuditEvent', 'the ids "." and ".." cannot be addressed in a URL path; search with `id:` instead.');
  let url: URL;
  try {
    url = new URL(`${options.endpoint.replace(/\/$/, '')}/v1/events/${encodeURIComponent(eventId)}`);
  } catch {
    throw new LogbirdError('read_request_failed');
  }
  const accept = (value: unknown, status: number): EventDetail => {
    const detail = value as Partial<EventDetail> | null;
    // Only the detail of the id asked for: never another event (a cache answering for another id) or an error envelope.
    if (
      !detail ||
      !['event', 'parents', 'childCount', 'operationSize', 'payload'].every((field) => Object.hasOwn(detail, field)) ||
      !isStoredEvent(detail.event) ||
      (detail.event as AuditEvent).id !== eventId ||
      !Array.isArray(detail.parents) ||
      !detail.parents.every(isStoredEvent) ||
      !isCount(detail.childCount) ||
      !validChildSpan(detail) ||
      !isCount(detail.operationSize) ||
      !Object.hasOwn(detail, 'payload')
    )
      throw new LogbirdError('read_invalid_response', { status });
    return detail as EventDetail;
  };
  return boundedRead<EventDetail | null>(options, url, signal, accept, null, exactJson);
}
const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

function validChildSpan(detail: Partial<EventDetail>): boolean {
  if (!Object.hasOwn(detail, 'childFirstAt') && !Object.hasOwn(detail, 'childLastAt')) return true;
  const { childFirstAt: first, childLastAt: last } = detail;
  return (first === null && last === null) || (instant(first) && instant(last) && first <= last);
}

/** How far back a reader's history reaches, from `GET /v1/project`. */
export interface HistoryHorizon {
  /**
   * The project's configured retention policy in days, the same for every reader of the project. Retention runs (hourly,
   * and right after the policy is shortened) delete older events for good. It is a policy, not a bound: between runs older
   * events can still be stored and found.
   */
  retentionDays: number;
  /**
   * The `timestamp` of the oldest event this key or token can find through search (within its scope), or null when it
   * finds none. It describes what is stored now, not what ever existed, and can move back as well as forward.
   */
  oldestEventAt: string | null;
}

/**
 * How far back the reader's history reaches: the project's retention policy and the oldest event the key or viewer
 * token can find through search, within its scope. For a whole-history read, use `oldestEventAt` as `from` and the end of
 * the searchable range as `to` (`range: { from: horizon.oldestEventAt, to: '2299-12-31T23:59:59.999Z' }`): an event can be dated up to
 * one day after the server received it, so a `to` from your own clock can miss events. Do not take an empty history
 * before `oldestEventAt` as proof that nothing happened. The request goes through the same bounded read as `readAuditTrail` and fails with
 * the same LogbirdError codes; a server without this route answers `read_http_error` with status 404.
 */
export async function readHistoryHorizon(options: ReadOptions, signal?: AbortSignal): Promise<HistoryHorizon> {
  signal?.throwIfAborted();
  if (typeof window !== 'undefined') throw new LogbirdError('read_server_only');
  let url: URL;
  try {
    url = new URL(`${options.endpoint.replace(/\/$/, '')}/v1/project`);
  } catch {
    signal?.throwIfAborted();
    throw new LogbirdError('read_request_failed');
  }
  return boundedRead(options, url, signal, (value, status) => {
    const horizon = value as Partial<HistoryHorizon> | null;
    if (
      !isObject(horizon) ||
      Array.isArray(horizon) ||
      !Object.hasOwn(horizon, 'retentionDays') ||
      !Number.isSafeInteger(horizon.retentionDays) ||
      (horizon.retentionDays as number) < 1 ||
      !Object.hasOwn(horizon, 'oldestEventAt') ||
      !(horizon.oldestEventAt === null || instant(horizon.oldestEventAt))
    )
      throw new LogbirdError('read_invalid_response', { status });
    return { retentionDays: horizon.retentionDays as number, oldestEventAt: horizon.oldestEventAt ?? null };
  });
}
/** JSON.parse that keeps exact number digits, or refuses where the runtime cannot keep them. */
function exactJson(text: string): unknown {
  if (!supportsExactJson && holdsInexactNumber(text)) throw new LogbirdError('read_inexact_number');
  return parseJsonExact(text);
}
/** A whole JSON number token, matched at one position (sticky), however long. */
const NUMBER_TOKEN = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
/** Whether a JSON text holds a number token (outside strings) that a double cannot represent exactly. */
function holdsInexactNumber(json: string): boolean {
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (c === '"') {
      for (i++; i < json.length && json[i] !== '"'; i++) if (json[i] === '\\') i++;
      continue;
    }
    if (c === '-' || (c !== undefined && c >= '0' && c <= '9')) {
      NUMBER_TOKEN.lastIndex = i;
      const token = NUMBER_TOKEN.exec(json)?.[0] ?? '';
      if (token && !isExactNumber(token, Number(token))) return true;
      i += Math.max(token.length - 1, 0);
    }
  }
  return false;
}

/** What the store holds (1900-01-01 to 2299-12-31, UTC): the only move the server makes to a requested bound. */
const STORE_MIN = Date.UTC(1900, 0, 1);
const STORE_MAX = Date.UTC(2299, 11, 31, 23, 59, 59, 999);
const sameBound = (asked: string, applied: string) => Date.parse(applied) === Math.min(STORE_MAX, Math.max(STORE_MIN, Date.parse(asked)));
/** A bound the SDK can compare with the server's: `Z` or an offset, or a date alone (midnight UTC). */
const UNAMBIGUOUS_BOUND = /(?:Z|[+-]\d{2}:?\d{2})$|^\d{4}-\d{2}-\d{2}$/i;
/** The server's instant form: ISO 8601 UTC with exactly three fractional digits. */
const instant = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const validRange = (range: unknown): range is { from: string; to: string } =>
  !!range &&
  typeof range === 'object' &&
  Object.hasOwn(range, 'from') &&
  Object.hasOwn(range, 'to') &&
  instant((range as { from?: unknown }).from) &&
  instant((range as { to?: unknown }).to) &&
  (range as { from: string }).from < (range as { to: string }).to;
/** A copy of an object's own fields on a null prototype: nothing added to Object.prototype later can join it. */
const bare = <T extends object>(value: T): T => Object.assign(Object.create(null) as T, value);
/** A trail for a whole pass: its window must have a start. */
export type WholeTrailQuery = Omit<TrailQuery, 'range'> & { range: { from: RangeBound; to?: RangeBound } };

/**
 * Every event of a trail, page after page: `for await (const event of iterateAuditTrail(options, trail))`. See the
 * contract in the README ("Reading a whole trail"). In short: the trail and options are read once, when called; the
 * first page must report the window asked for (only the store limits, 1900 to 2299, may move a bound) and every later
 * page is sent with that window and must report it; every event of a page must lie in it, and a cursor already used
 * ends the pass. A page that fails a check fails the pass (`read_window_unverified` or `read_invalid_response`) before
 * any of its events is yielded, so a pass never yields a row twice, a row outside the window, or stops early without
 * an error. A completed pass holds every event stored in the window when each page was read, once; it is not a
 * snapshot (an event stored meanwhile behind the position is not returned).
 */
export function iterateAuditTrail(options: ReadOptions, trail: WholeTrailQuery, signal?: AbortSignal): AsyncGenerator<AuditEvent, void, undefined> {
  const snapshot = snapshotTrail(trail, 'iterateAuditTrail');
  const range = Object.hasOwn(snapshot, 'range') ? snapshot.range : undefined;
  if (typeof range !== 'object' || range === null || !Object.hasOwn(range, 'from'))
    fail('iterateAuditTrail', 'a whole trail needs `range: { from }` (`SERVER_DEFAULT_RANGE` reads only the last 24 hours).');
  // Rebuilt from the snapshot's own fields on null prototypes, so nothing inherited can add a bound or an order.
  const own = bare({ ...snapshot, range: bare({ ...(range as object) }), limit: Object.hasOwn(snapshot, 'limit') ? snapshot.limit : 200 });
  const first = bare(trailQuery(own as TrailQuery));
  for (const bound of [first.from, first.to])
    if (bound !== undefined && !UNAMBIGUOUS_BOUND.test(bound))
      fail('iterateAuditTrail', 'a bound has no time zone: give it `Z` or an offset (or pass a Date), so each page can be checked.');
  if (!isRecord(options)) fail('iterateAuditTrail', 'expects an options object.');
  // Read once: the pass uses the endpoint, key and transport given when it was created.
  let transport: unknown;
  try {
    transport = options.fetch;
  } catch {
    throw new LogbirdError('read_request_failed');
  }
  if (transport !== undefined && typeof transport !== 'function') fail('iterateAuditTrail', '`fetch` must be a function.');
  // The default transport too: a later change to globalThis.fetch does not reach a pass already created.
  const reader: ReadOptions = Object.freeze({
    endpoint: text('iterateAuditTrail', 'endpoint', options.endpoint),
    readKey: text('iterateAuditTrail', 'readKey', options.readKey),
    fetch: (transport ?? globalThis.fetch) as typeof fetch,
  });
  return pages(reader, first, signal);
}
async function* pages(reader: ReadOptions, first: Partial<SearchQuery>, signal?: AbortSignal): AsyncGenerator<AuditEvent, void, undefined> {
  const asked = { from: first.from as string, to: first.to };
  const used = new Set<string>(first.cursor ? [first.cursor] : []);
  const yielded = new Set<string>();
  let query = first;
  let pinned: { from: string; to: string } | undefined;
  for (;;) {
    // readAuditTrail checks the page's shape (rows, nextCursor null or a string); the window is checked here.
    const page = await readAuditTrail(reader, query, signal);
    const reported: unknown = Object.hasOwn(page, 'range') ? page.range : undefined;
    if (pinned ? !validRange(reported) || reported.from !== pinned.from || reported.to !== pinned.to : reported !== undefined) {
      if (
        pinned ||
        !validRange(reported) ||
        !sameBound(asked.from, reported.from) ||
        (asked.to !== undefined ? !sameBound(asked.to, reported.to) : Date.parse(reported.to) > STORE_MAX)
      )
        throw new LogbirdError('read_window_unverified');
      pinned = { from: reported.from, to: reported.to };
    }
    // Without a reported window or a `to` there is no end to check rows against: refuse before yielding anything.
    if (!pinned && asked.to === undefined) throw new LogbirdError('read_window_unverified');
    const start = Date.parse(pinned?.from ?? asked.from);
    const end = Date.parse((pinned?.to ?? asked.to) as string);
    for (const event of page.data) {
      const at = Date.parse(event.timestamp);
      if (!(at >= start && at < end)) throw new LogbirdError('read_window_unverified');
    }
    const next = page.nextCursor;
    // A repeated cursor would loop.
    // A cursor that cannot be sent back as given (empty, or not well-formed text) would restart or break the pass.
    if (next !== null && (next === '' || /[\uD800-\uDFFF]/u.test(next) || used.has(next))) throw new LogbirdError('read_invalid_response');
    for (const event of page.data) {
      signal?.throwIfAborted();
      if (yielded.has(event.id)) continue; // an id stored at two positions (older data) is yielded once
      yielded.add(event.id);
      yield event;
    }
    if (next === null) return;
    used.add(next);
    query = bare({ ...query, ...(pinned ?? {}), cursor: next });
  }
}
