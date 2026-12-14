import type { ActionCatalogue, ActionDefinition } from './actions';
import { getCaptureQueue } from './capture-queue';
import { LogbirdError, safeDiagnostic } from './errors';
import { checkEventBounds, stringifyEvent } from './event-bounds';
import { type EntityId, type EventClient, type EventGeo, type EventInput, type Logbird, uuidv7 } from './index';
import { INDEXED_TARGETS, type LogbirdWarning } from './party-warnings';
export interface AuditCarrier {
  operationId: string;
  requestId?: string;
  traceId?: string;
  parentEventId?: string;
  actor?: EventInput['actor'];
  impersonator?: EventInput['impersonator'];
  tenant?: EventInput['tenant'];
}
/** Context a request or job adds to its later events with `audit.set()`. Its correlation ids are fixed. */
export interface AuditScopeContext {
  parentEventId?: string;
  ip?: string;
  userAgent?: string;
  client?: EventClient;
  geo?: EventGeo;
  /** Fixed for the request or job: set it with the `operationId` resolver or `useOperationHeader`. */
  operationId?: never;
  /** Fixed for the request or job: set it with the `requestId` resolver or `useRequestIdHeader`. */
  requestId?: never;
  /** Fixed for the request: it comes from `traceparent`. */
  traceId?: never;
  [key: string]: unknown;
}
/**
 * What `audit.set()` adds to every later event of the request or job. Targets are deliberately absent: a target says
 * what one action acted on, and a request-wide default would put it on unrelated actions of the same request.
 */
export interface AuditScope {
  /** Replaces the resolved actor (not merged field by field). `undefined` sends none. */
  actor?: EventInput['actor'];
  impersonator?: EventInput['impersonator'];
  tenant?: EventInput['tenant'];
  /** Merged one level deep into what earlier `set()` calls gave; later keys win. */
  metadata?: Record<string, unknown>;
  /** Merged one level deep, like `metadata`. */
  context?: AuditScopeContext;
}
export interface Audit {
  (action: string, event?: Partial<EventInput>): string;
  pending(): Promise<void>;
  carrier(partial?: Partial<AuditCarrier>): Promise<AuditCarrier>;
  /**
   * Adds to every event this audit records **after** the call (events already recorded keep what they had).
   * Precedence, highest first: the event's own fields, then `set()`, then the capture resolvers, then the client's
   * `defaults`. `actor`, `impersonator` and `tenant` replace; `metadata` and `context` merge one level deep. A carrier
   * made afterwards carries the actor, impersonator, tenant and `parentEventId` set here. Never throws: an unreadable
   * value is reported through `onError` (`capture_failed`) and that call changes nothing.
   */
  set(scope: AuditScope): void;
}
/** A capture option computed per request or job from the host's context, synchronously or not. */
export type Resolver<C, T> = (context: C) => T | Promise<T>;
export interface CaptureOptions<C> {
  client: Logbird;
  actor?: Resolver<C, EventInput['actor']>;
  impersonator?: Resolver<C, EventInput['impersonator']>;
  tenant?: Resolver<C, EventInput['tenant']>;
  executor?: Resolver<C, EventInput['executor']>;
  ip?: Resolver<C, string | undefined>;
  requestId?: Resolver<C, string | undefined>;
  operationId?: Resolver<C, string | undefined>;
  /**
   * Use an inbound `x-logbird-operation` header as the operation id, so one operation can span services. When it is off,
   * absent or longer than 256 characters, each request gets a new operation id. Defaults to `false`; only `true` turns it on. This sets only the
   * SDK's fallback: an `operationId` resolver that returns a value, or an id set on the event, takes precedence, and
   * what those return is up to your code.
   *
   * Turn it on only for traffic between your own services, behind a trusted ingress that strips or overwrites the header
   * on requests from outside. Any caller can send it, so without that a client can group its requests with someone else's
   * operation in the audit trail.
   */
  useOperationHeader?: boolean;
  /**
   * Use an inbound `x-request-id` header as the request id when present (a longer value than 256 characters is ignored,
   * never cut); otherwise a generated id. Defaults to `false`; only `true` turns it on. This sets only the SDK's fallback: a `requestId` resolver
   * that returns a value, or an id set on the event, takes precedence, and what those return is up to your code.
   *
   * Turn it on only behind a trusted ingress (a gateway or load balancer) that sets this header itself, or strips or
   * overwrites one a client sent. Any caller can send the header, so without that a client chooses the request id its
   * events are recorded and searched under, and can make unrelated requests look like one.
   */
  useRequestIdHeader?: boolean;
  /**
   * Fill `context.geo` from the headers a trusted edge adds: `'cloudflare'` reads `cf-ipcountry` (country only; `XX` and
   * `T1` are ignored), `'vercel'` reads `x-vercel-ip-country`, `x-vercel-ip-country-region` and `x-vercel-ip-city`
   * (URL-decoded). A resolver computes it per event instead. Off by default; a `geo` set on the event or with
   * `audit.set()` takes precedence.
   *
   * Turn a preset on only when that edge is the only way in: it sets these headers on every request, replacing what a
   * client sent. Reached any other way, any caller can send them and choose the country its events are recorded with.
   */
  geo?: 'cloudflare' | 'vercel' | Resolver<C, EventGeo | undefined>;
  onError?: (error: LogbirdError) => void;
}
export function report(onError: CaptureOptions<unknown>['onError'], error: unknown, client?: Logbird, refusedAction?: string): void {
  if (client) {
    const queue = getCaptureQueue(client);
    if (refusedAction !== undefined) queue.refuse({ action: refusedAction });
    queue.notify(onError, error);
    return;
  }
  if (onError)
    void Promise.resolve()
      .then(() => onError(safeDiagnostic(error, 'capture_failed')))
      .catch(() => undefined);
}
type OnError = CaptureOptions<unknown>['onError'];
type ReportOptions = Pick<CaptureOptions<unknown>, 'client' | 'onError'>;
/** `onError` may be an application getter: one that throws leaves the failure unreported, it never fails the capture. */
function readOnError(options: Pick<ReportOptions, 'onError'>): OnError {
  try {
    return options.onError;
  } catch {
    return undefined;
  }
}
/** `report` for options whose `client` or `onError` getter may throw. */
function reportFrom(options: ReportOptions, error: unknown, refusedAction?: string): void {
  let client: Logbird | undefined;
  try {
    client = options.client;
  } catch {
    // Reported through onError alone.
  }
  report(readOnError(options), error, client, refusedAction);
}
/**
 * Captures the request's correlation once and returns the request-scoped `audit` function. The operation and request
 * ids follow `useOperationHeader` and `useRequestIdHeader`. The trace id comes from a well-formed inbound `traceparent`
 * header (W3C Trace Context). Any caller can send one, so a trace id is a correlation hint, not identity, and a
 * `trace:` search should be read that way; an ingress that must not trust it should strip or overwrite the header.
 */
export async function createAudit<C>(options: CaptureOptions<C>, context: C, request: Request): Promise<Audit> {
  return requestAudit(options, context, request);
}
/** Without own `undefined` fields, so the envelope never erases the client's `defaults` (context.geo, tenant…). */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}
/** What the automatic request event fixes when the request starts (`asParent`). */
interface RequestPins {
  parentEventId: string;
  operationId?: string;
}
async function requestAudit<C>(options: CaptureOptions<C>, context: C, request: Request, pins?: RequestPins): Promise<Audit> {
  if (typeof window !== 'undefined') throw new LogbirdError('capture_server_only');
  // A correlation id is used whole or not at all (#206): cutting two long ids to 256 characters could make them one.
  // Longer than 256 means ignored, with the usual generated fallback, as in the ASP.NET Core integration.
  const header = (name: string) => {
    const value = request.headers.get(name);
    return value && value.length <= 256 ? value : undefined;
  };
  // W3C Trace Context versioning (#351): version 00 has exactly four fields. A higher version may append dash-delimited
  // fields after the flags; a reader takes the known fields and ignores the rest.
  const traceMatch = request.headers.get('traceparent')?.match(/^([\da-f]{2})-([\da-f]{32})-([\da-f]{16})-[\da-f]{2}(-.*)?$/);
  const trace = traceMatch && (traceMatch[1] !== '00' || traceMatch[4] === undefined) ? traceMatch : undefined;
  // Geo preset warnings wait until the audit (and its client's warning route) exists.
  const geoWarnings: LogbirdWarning[] = [];
  let preset: string | undefined;
  try {
    const geo = options.geo;
    preset = typeof geo === 'string' ? geo : undefined;
  } catch {
    // A throwing option getter never fails the request.
    reportFrom(options, new LogbirdError('capture_failed'));
  }
  // Inbound correlation headers are used only when the application opts in (#321): any caller can send them. Only
  // `true` opts in, so a value wired from an environment variable (the string 'false') fails closed, as does a getter
  // that throws.
  const optsIn = (option: 'useOperationHeader' | 'useRequestIdHeader') => {
    try {
      return options[option] === true;
    } catch {
      reportFrom(options, new LogbirdError('capture_failed'));
      return false;
    }
  };
  // A pinned tree keeps one operation id for the request and its events, whatever the resolver answers later. The
  // options object itself is passed on untouched: inherited resolvers and getters keep working, read lazily.
  const audit = capture(
    options,
    context,
    {
      action: '',
      executor: { type: 'api' },
      context: compact({
        operationId: pins?.operationId ?? (optsIn('useOperationHeader') ? header('x-logbird-operation') : undefined) ?? uuidv7(),
        requestId: (optsIn('useRequestIdHeader') ? header('x-request-id') : undefined) ?? uuidv7(),
        // W3C Trace Context, as in the ASP.NET Core integration: version ff is forbidden, an all-zero trace or parent id is
        // invalid.
        traceId: trace && trace[1] !== 'ff' && trace[2] !== '0'.repeat(32) && trace[3] !== '0'.repeat(16) ? trace[2] : undefined,
        userAgent: request.headers.get('user-agent')?.slice(0, 1024) ?? undefined,
        // Edge headers are read only for a preset the application named (any other value fails closed).
        geo: preset === undefined ? undefined : edgeGeo(preset, request.headers, (warning) => geoWarnings.push(warning)),
        parentEventId: pins?.parentEventId,
      }),
    },
    pins !== undefined,
  );
  const warnAudit = Reflect.get(audit, auditWarn) as (warning: LogbirdWarning) => void;
  for (const warning of geoWarnings) warnAudit(warning);
  return audit;
}
const GEO_TEXT = 128;
/**
 * The geo fields the server accepts (country: two upper-case letters; region and city: text up to 128 characters).
 * Keep producer extensions and drop only invalid known fields with a `geo_invalid` warning.
 */
function cleanGeo(value: unknown, warn: (warning: LogbirdWarning) => void): EventGeo | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    warn({ code: 'geo_invalid', field: 'context.geo' });
    return undefined;
  }
  checkEventBounds(value);
  const out: EventGeo = { ...value };
  // A custom serializer must not replace the validated fields when the event is sent.
  if (typeof out.toJSON === 'function') delete out.toJSON;
  for (const field of ['country', 'region', 'city'] as const) {
    const text = out[field];
    if (typeof text === 'string' && (field === 'country' ? COUNTRY.test(text) : text.length <= GEO_TEXT)) continue;
    if (text !== undefined) warn({ code: 'geo_invalid', field: `context.geo.${field}` });
    delete out[field];
  }
  return Object.keys(out).length ? out : undefined;
}
/** An owned, plain copy of a value under the same JSON rules as `track` (toJSON applied); throws when it has none. */
function plainCopy(value: unknown): unknown {
  if (value === undefined) return undefined;
  const text = stringifyEvent(value);
  if (text === undefined) throw new LogbirdError('capture_failed');
  return JSON.parse(text);
}
/** A plain copy of a record that keeps its explicit `undefined` keys (a deliberate clear) and drops functions. */
function plainRecord(value: unknown): Record<string, unknown> {
  checkEventBounds(value);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new LogbirdError('capture_failed');
  // A record with toJSON is what toJSON returns, read before anything is removed from it.
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    const copy = plainCopy(value);
    if (copy === null || typeof copy !== 'object' || Array.isArray(copy)) throw new LogbirdError('capture_failed');
    return copy as Record<string, unknown>;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const item = (value as Record<string, unknown>)[key];
    if (item === undefined) out[key] = undefined;
    else if (typeof item !== 'function' && typeof item !== 'symbol') out[key] = plainCopy(item);
  }
  return out;
}
const COUNTRY = /^[A-Z]{2}$/;
function edgeGeo(preset: string, headers: Headers, warn: (warning: LogbirdWarning) => void): EventGeo | undefined {
  const country = (name: string) => {
    const value = headers.get(name)?.trim().toUpperCase();
    if (!value) return;
    // XX: unknown, T1: Tor (Cloudflare). Both are the edge saying "no country", not a bad value: left out silently.
    if (value === 'XX' || value === 'T1') return;
    if (COUNTRY.test(value)) return value;
    warn({ code: 'geo_invalid', field: 'context.geo.country' });
  };
  const text = (name: string, field: 'region' | 'city'): string | undefined => {
    const value = headers.get(name);
    if (!value) return;
    let decoded: string | undefined;
    try {
      decoded = decodeURIComponent(value).trim();
    } catch {
      // Not valid percent-encoding.
    }
    // Used whole or not at all, like the correlation ids.
    if (decoded !== undefined && decoded.length <= GEO_TEXT) return decoded || undefined;
    warn({ code: 'geo_invalid', field: `context.geo.${field}` });
  };
  let geo: EventGeo;
  if (preset === 'cloudflare') geo = { country: country('cf-ipcountry') };
  else if (preset === 'vercel')
    geo = {
      country: country('x-vercel-ip-country'),
      region: text('x-vercel-ip-country-region', 'region'),
      city: text('x-vercel-ip-city', 'city'),
    };
  else return;
  const present = Object.fromEntries(Object.entries(geo).filter(([, value]) => value !== undefined)) as EventGeo;
  return Object.keys(present).length ? present : undefined;
}
const auditWarn = Symbol.for('@logbird/sdk/audit-warn/v1');
const auditCount = Symbol.for('@logbird/sdk/audit-count/v1');
const SCOPE_PARTIES = ['actor', 'impersonator', 'tenant'] as const;
/**
 * Serialized UTF-8 bytes `set()` may hold in all (parties, metadata and context together): a quarter of the 256 KiB
 * event limit, so the scope plus an ordinary event stays under it.
 */
const SCOPE_BYTES = 64 * 1024;
/** Fills what the event leaves out from the scope captured when audit() was called. */
/** A copy of a scope value (plain JSON data), so no event shares an object with the scope or another event. */
const copyOwn = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));
/** A copy of a scope record that keeps its explicit `undefined` keys (deliberate clears). */
const ownRecord = (record: Record<string, unknown>) => Object.fromEntries(Object.entries(record).map(([key, value]) => [key, copyOwn(value)]));
/** Fills what the event leaves out from the scope captured when audit() was called, with copies of its own. */
function applyScope(scope: AuditScope, event: Partial<EventInput>): Partial<EventInput> {
  const out: Partial<EventInput> = { ...event };
  for (const field of SCOPE_PARTIES) if (!Object.hasOwn(event, field) && Object.hasOwn(scope, field)) out[field] = copyOwn(scope[field]) as never;
  // An event that sets `metadata` or `context` to a non-object keeps its own value: the event's fields win.
  if (scope.metadata && (!Object.hasOwn(event, 'metadata') || (event.metadata && typeof event.metadata === 'object')))
    out.metadata = { ...ownRecord(scope.metadata), ...event.metadata };
  if (scope.context && (!Object.hasOwn(event, 'context') || (event.context && typeof event.context === 'object')))
    out.context = { ...ownRecord(scope.context), ...event.context };
  return out;
}
function capture<C>(options: CaptureOptions<C>, context: C, envelope: EventInput, operationPinned = false): Audit {
  let client: Logbird | undefined;
  let clientRead = false;
  try {
    client = options.client;
    clientRead = true;
  } catch {
    // A throwing `client` getter never fails the request: the audit still answers, and records nothing.
    report(readOnError(options), new LogbirdError('capture_failed'));
  }
  const queue = clientRead ? getCaptureQueue(client as Logbird) : undefined;
  const local = new Set<Promise<unknown>>();
  let scope: AuditScope = {};
  let recorded = 0;
  const warn = (warning: LogbirdWarning) => queue?.warn?.(warning);
  const notify = (error: LogbirdError) => {
    const onError = readOnError(options);
    if (queue) queue.notify(onError, error);
    else report(onError, error);
  };
  function register<T>(promise: Promise<T>, release?: AbortSignal): Promise<T> {
    // Keep the original carrier for the caller, but release pending() on disabled shutdown.
    const held = release
      ? new Promise<void>((done) => {
          const finish = () => {
            release.removeEventListener('abort', finish);
            done();
          };
          void promise.then(finish, finish);
          if (release.aborted) finish();
          else release.addEventListener('abort', finish, { once: true });
        })
      : promise;
    local.add(held);
    const remove = () => {
      local.delete(held);
    };
    void held.then(remove, remove);
    return promise;
  }
  async function resolve(event: Partial<EventInput>, carrierOnly = false): Promise<EventInput> {
    const merged: EventInput = { ...envelope, ...event, action: event.action ?? '', context: { ...envelope.context, ...event.context } };
    const fields = carrierOnly
      ? (['actor', 'impersonator', 'tenant', 'requestId', 'operationId'] as const)
      : (['actor', 'impersonator', 'tenant', 'executor', 'ip', 'requestId', 'operationId', 'geo'] as const);
    type Field = (typeof fields)[number];
    const holder = (field: Field, of: Partial<EventInput>): Record<string, unknown> | undefined =>
      field === 'ip' || field === 'requestId' || field === 'operationId' || field === 'geo' ? of.context : of;
    const failed = (field: Field) => {
      delete holder(field, merged)?.[field];
      notify(new LogbirdError('capture_resolver_failed'));
    };
    const resolvers: [Field, Resolver<C, unknown>][] = [];
    for (const field of fields) {
      const overrides = holder(field, event);
      if (overrides && Object.hasOwn(overrides, field)) continue;
      if (field === 'operationId' && operationPinned) continue;
      try {
        // Read here, inside the try: an option getter that throws is reported like a failing resolver.
        // A geo preset is a string, read from the headers once in createAudit.
        const resolver = options[field] as Resolver<C, unknown> | string | undefined;
        if (typeof resolver === 'function') resolvers.push([field, resolver]);
      } catch {
        failed(field);
      }
    }
    if (!carrierOnly) {
      // No resolver runs for an event `track` is sure to refuse as too large (#399). Measured without what may still
      // shrink (the values the resolvers replace, and geo, which is cleaned below), so it never exceeds what `track`
      // measures.
      const known: EventInput = { ...merged, context: { ...merged.context } };
      for (const [field] of resolvers) delete holder(field, known)?.[field];
      delete known.context?.geo;
      checkEventBounds(known);
    }
    await Promise.all(
      resolvers.map(async ([field, resolver]) => {
        try {
          let value = await resolver(context);
          // A provider result may include precise coordinates and IPs. Only explicit event/scope data opts into extensions.
          if (field === 'geo' && value && typeof value === 'object' && !Array.isArray(value)) {
            const { country, region, city } = value as EventGeo;
            value = { country, region, city };
          }
          // Missing correlation (and geo) resolvers retain the request's fallback.
          const target = holder(field, merged);
          if (target && (value !== undefined || (field !== 'requestId' && field !== 'operationId' && field !== 'geo'))) target[field] = value;
        } catch {
          failed(field);
        }
      }),
    );
    if (!carrierOnly && merged.context && Object.hasOwn(merged.context, 'geo')) {
      // The key stays when it is undefined (an explicit clear, or a value with nothing valid left): it overrides the
      // client's `defaults.context.geo`, as any explicit key does.
      merged.context.geo = cleanGeo(merged.context.geo, warn);
    }
    return merged;
  }
  const audit = ((action: string, event: Partial<EventInput> = {}) => {
    recorded++;
    // The scope as it is now: a later set() does not reach this event, even though it resolves later.
    const scoped = scope;
    let supplied: unknown;
    let invalidId = false;
    try {
      supplied = event.id;
    } catch {
      invalidId = true;
    }
    const id = typeof supplied === 'string' && supplied.trim() ? supplied : uuidv7();
    const timestamp = new Date().toISOString();
    const task = queue?.defer(
      { action, id },
      async () => {
        if (invalidId) throw new LogbirdError('capture_failed');
        checkEventBounds(event, action.length);
        checkEventBounds(supplied);
        const fields = Object.fromEntries(
          Object.keys(event)
            .filter((key) => key !== 'id')
            .map((key) => [key, event[key]]),
        );
        const occurredAt = fields.occurredAt;
        return resolve({
          ...applyScope(scoped, fields),
          action,
          id,
          occurredAt: typeof occurredAt === 'string' || typeof occurredAt === 'number' ? occurredAt : timestamp,
        });
      },
      notify,
    );
    if (task) register(task);
    return id;
  }) as Audit;
  audit.pending = async () => {
    while (local.size) await Promise.allSettled([...local]);
  };
  const prepareCarrier = async (partial: Partial<AuditCarrier>) => {
    try {
      const { actor, impersonator, tenant, ...correlation } = partial;
      const scoped = scope;
      const parties = applyScope(
        { ...scoped, metadata: undefined, context: undefined },
        {
          ...('actor' in partial ? { actor } : {}),
          ...('impersonator' in partial ? { impersonator } : {}),
          ...('tenant' in partial ? { tenant } : {}),
        },
      );
      // set() may point later events at a parent, or clear it with `parentEventId: undefined`: carriers follow both.
      const parent = scoped.context && Object.hasOwn(scoped.context, 'parentEventId') ? { parentEventId: scoped.context.parentEventId } : {};
      const event = await resolve({ ...parties, context: { ...parent, ...correlation } }, true);
      return JSON.parse(
        JSON.stringify({
          operationId: event.context?.operationId ?? envelope.context?.operationId,
          requestId: event.context?.requestId,
          traceId: event.context?.traceId,
          parentEventId: event.context?.parentEventId,
          actor: event.actor,
          impersonator: event.impersonator,
          tenant: event.tenant,
        }),
      ) as AuditCarrier;
    } catch {
      throw new LogbirdError('capture_failed');
    }
  };
  audit.carrier = (partial = {}) => register(prepareCarrier(partial), queue?.released);
  audit.set = (partial) => {
    try {
      if (!partial || typeof partial !== 'object') return;
      // Every value is read once and copied here, under the same JSON rules as `track`: what the caller changes on its
      // objects later reaches no event or carrier. A value that cannot be copied fails this call only; the scope keeps
      // what it had.
      checkEventBounds(partial);
      const next: AuditScope = { ...scope };
      for (const field of SCOPE_PARTIES) {
        if (Object.hasOwn(partial, field)) next[field] = plainCopy(partial[field]) as never;
      }
      if (partial.metadata !== undefined) next.metadata = { ...scope.metadata, ...plainRecord(partial.metadata) };
      if (partial.context !== undefined) {
        // Copied (toJSON applied) before the reserved keys are removed, so nothing can bring them back.
        const { operationId: _operation, requestId: _request, traceId: _trace, ...rest } = plainRecord(partial.context);
        if (Object.hasOwn(rest, 'geo')) {
          const geo = cleanGeo(rest.geo, warn);
          if (geo) rest.geo = geo;
          else if (rest.geo !== undefined) delete rest.geo;
        }
        next.context = { ...scope.context, ...rest };
      }
      // One budget for everything set() holds, so an ordinary event still fits the 256 KiB event limit.
      if (new TextEncoder().encode(JSON.stringify(next)).length > SCOPE_BYTES) throw new LogbirdError('capture_failed');
      scope = next;
    } catch {
      notify(new LogbirdError('capture_failed'));
    }
  };
  Object.defineProperty(audit, auditWarn, { value: warn });
  Object.defineProperty(audit, auditCount, { get: () => recorded });
  return audit;
}
export interface JobAuditOptions {
  client: Logbird;
  job: { id?: string | number; name?: string; queueName?: string; attemptsMade?: number };
  carrier?: AuditCarrier;
  executor?: { id?: string; name?: string };
  actor?: EventInput['actor'];
  impersonator?: EventInput['impersonator'];
  tenant?: EventInput['tenant'];
  onError?: CaptureOptions<unknown>['onError'];
}
export function jobAudit(options: JobAuditOptions): Audit {
  const { job, carrier, executor } = options;
  return capture({ client: options.client, onError: options.onError }, undefined, {
    action: '',
    actor: options.actor ?? carrier?.actor ?? { type: 'system', id: 'scheduler' },
    ...compact({ impersonator: options.impersonator ?? carrier?.impersonator, tenant: options.tenant ?? carrier?.tenant }),
    executor: {
      type: 'worker',
      id: executor?.id ?? job.queueName ?? 'worker',
      name: executor?.name ?? job.name,
      jobId: job.id === undefined ? undefined : String(job.id),
      attempt: (job.attemptsMade ?? 0) + 1,
    },
    context: compact({
      operationId: carrier?.operationId ?? uuidv7(),
      requestId: carrier?.requestId,
      traceId: carrier?.traceId,
      parentEventId: carrier?.parentEventId,
    }),
  });
}
export async function shutdown(options: Pick<CaptureOptions<unknown>, 'client' | 'onError'>): Promise<void> {
  await options.client.shutdown().catch((error) => {
    reportFrom(options, error);
    throw error;
  });
}

// --- The automatic request event -------------------------------------------------------------------------------------

/** The automatic request event of an adapter: one `http.<method>` event per tracked request. */
export interface AutoTrackOptions<C> {
  /** Methods tracked, matched exactly (upper case, as the request has them). Defaults to POST, PUT, PATCH and DELETE. */
  methods?: string[];
  /** Return `true` to send no request event. Runs after the handler, or before it with `asParent`. */
  skip?: (context: C) => boolean;
  /**
   * Allocate the request event's id when the request starts and make it the `context.parentEventId` of the request's
   * other events (those that set none themselves), so the console's operation tree shows the request with its actions
   * under it. The request event is still sent at the end, dated when the request started, and the operation id is
   * resolved once at the start for the whole tree. Defaults to `false`.
   *
   * Delivery is not atomic: under queue pressure (`maxQueueSize`) an action can be delivered while its request event is
   * dropped as `queue_full`, leaving the action pointing at a parent that was never stored.
   */
  asParent?: boolean;
  /** Record the thrown error's message (cut to 256 characters) in the request event. Defaults to `false`. */
  includeErrorMessage?: boolean;
}
/** What the request event records about an error the handler threw. Never a stack; the message only on request. */
export interface RequestErrorSummary {
  name: string;
  code?: string | number;
  status?: number;
  message?: string;
}
/** How a request ended, read by `RequestCapture.finish` only when the request is tracked. */
export interface RequestResult {
  path: string;
  /** The final status; leave it out when it is not known (an exception escaped the handler). */
  status?: number;
  error?: unknown;
  /** `true` when the handler threw, whatever value it threw. */
  threw?: boolean;
  /** `true` when the request ended without a response this adapter can read (recorded as a failure, no status). */
  incomplete?: boolean;
}
export interface RequestCapture {
  audit: Audit;
  /**
   * Sends the request event (when this request is tracked) with its path, status, duration, error summary and the
   * number of events the request recorded. `read` runs only for a tracked request, so an untracked one touches nothing
   * of the response. Call it once, after the handler. Never throws.
   */
  finish(read: () => RequestResult): void;
}
const DEFAULT_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];
/** How long `asParent` waits for the `operationId` resolver before the handler runs. */
const PIN_RESOLVER_MS = 1000;
const monotonic = (): number => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

function own(error: unknown, key: string): unknown {
  try {
    return (error as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}
const IDENTIFIER = /^[A-Za-z0-9_.:-]{1,64}$/;
/**
 * The safe summary of a thrown value: its name, and a `code` and HTTP `status` when it has them. A name or code is kept
 * only when it looks like an identifier (`/^[A-Za-z0-9_.:-]{1,64}$/`) and is not the error's message or stack, so free
 * text never reaches the event unless `includeMessage` asks for it.
 */
export function summarizeError(error: unknown, includeMessage = false): RequestErrorSummary {
  const summary: RequestErrorSummary = { name: 'Error' };
  if (error === null || typeof error !== 'object') return summary;
  const message = own(error, 'message');
  const stack = own(error, 'stack');
  const identifier = (value: unknown): value is string =>
    typeof value === 'string' &&
    IDENTIFIER.test(value) &&
    value !== message &&
    value !== stack &&
    !(typeof message === 'string' && message.includes(value) && value.length > 16);
  const name = own(error, 'name');
  let constructorName: unknown;
  try {
    constructorName = Object.getPrototypeOf(error)?.constructor?.name;
  } catch {
    // A hostile prototype: keep the plain name.
  }
  // A subclass that does not set `name` (Hono's HTTPException) is named by its constructor.
  const chosen = identifier(name) && name !== 'Error' ? name : constructorName;
  if (identifier(chosen) && chosen !== 'Object') summary.name = chosen;
  const code = own(error, 'code');
  if (identifier(code) || (typeof code === 'number' && Number.isFinite(code))) summary.code = code;
  const status = own(error, 'status') ?? own(error, 'statusCode');
  if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) summary.status = status;
  if (includeMessage && typeof message === 'string' && message) summary.message = message.slice(0, 256);
  return summary;
}

/**
 * For adapters: captures the request like `createAudit` and prepares its automatic request event. With
 * `autoTrack.asParent`, the request event's id is the default `parentEventId` of the request's other events and the
 * operation id is resolved once, at the start. A throwing option or `skip` never fails the request: it is reported
 * through `onError` and the request is not tracked.
 */
export async function captureRequest<C>(
  options: CaptureOptions<C>,
  context: C,
  request: Request,
  autoTrack?: AutoTrackOptions<C>,
): Promise<RequestCapture> {
  const started = monotonic();
  const startedAt = new Date().toISOString();
  let tracked = false;
  let action = '';
  let asParent = false;
  let includeMessage = false;
  let skip: AutoTrackOptions<C>['skip'];
  try {
    if (autoTrack) {
      // Matched exactly, as before: `methods: ['post']` tracks nothing, since the method is upper case.
      const methods = autoTrack.methods ?? DEFAULT_METHODS;
      tracked = Array.isArray(methods) && methods.includes(request.method);
      action = `http.${request.method.toLowerCase()}`;
      asParent = autoTrack.asParent === true;
      includeMessage = autoTrack.includeErrorMessage === true;
      skip = autoTrack.skip;
    }
  } catch {
    tracked = false;
    reportFrom(options, new LogbirdError('capture_failed'));
  }
  let pins: RequestPins | undefined;
  if (tracked && asParent) {
    let skipped = false;
    try {
      // Decided before the handler, so no event points at a request event that is never sent.
      skipped = skip?.(context) === true;
    } catch {
      skipped = true;
      reportFrom(options, new LogbirdError('capture_failed'), action);
    }
    if (skipped) tracked = false;
    else {
      pins = { parentEventId: uuidv7() };
      try {
        const resolver = options.operationId;
        if (typeof resolver === 'function') {
          // Awaited before the handler runs, so it is bounded: a resolver that does not settle in time is reported and
          // the tree keeps the generated (or header) operation id.
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new LogbirdError('capture_resolver_failed')), PIN_RESOLVER_MS);
            (timer as { unref?: () => void }).unref?.();
          });
          try {
            const value = await Promise.race([Promise.resolve(resolver(context)), timeout]);
            if (typeof value === 'string' && value) pins.operationId = value;
          } finally {
            clearTimeout(timer);
          }
        }
      } catch {
        reportFrom(options, new LogbirdError('capture_resolver_failed'));
      }
    }
  }
  const audit = await requestAudit(options, context, request, pins);
  let finished = false;
  return {
    audit,
    finish(read) {
      if (finished || !tracked) return;
      finished = true;
      try {
        if (!pins && skip?.(context)) return;
        const events = Reflect.get(audit, auditCount) as number;
        const result = read();
        const status = typeof result.status === 'number' ? result.status : undefined;
        const thrown = result.threw === true || (result.error !== undefined && result.error !== null);
        const failed = thrown || result.incomplete === true;
        audit(action, {
          ...(pins ? { id: pins.parentEventId, occurredAt: startedAt } : {}),
          outcome: failed || (status !== undefined && status >= 400) ? 'failure' : 'success',
          // The request event is the root of its tree in both modes, never a child of what set() pointed events at.
          context: { parentEventId: undefined },
          metadata: {
            path: result.path,
            ...(status === undefined ? {} : { status }),
            durationMs: Math.round(monotonic() - started),
            events,
            ...(thrown ? { error: summarizeError(result.error, includeMessage) } : {}),
          },
        });
      } catch {
        reportFrom(options, new LogbirdError('capture_failed'), action);
      }
    },
  };
}

// --- Typed actions ---------------------------------------------------------------------------------------------------

/** The named fields of an event, without its index signature. */
export type EventFields = { [K in keyof EventInput as string extends K ? never : number extends K ? never : K]?: EventInput[K] };
/** A target of one of the given types. */
export type ActionTarget<T extends string> = { type: T; id: EntityId; name?: string; [key: string]: unknown };
/** The string members of a declared type list. */
export type TargetTypes<X> = X extends readonly (infer T)[] ? Extract<T, string> : never;
/** The `targets` a catalogue entry requires or allows. */
export type ActionTargets<D extends ActionDefinition> = D extends { targets: readonly [string, ...string[]] }
  ? {
      targets: [
        ActionTarget<TargetTypes<D['targets']> | TargetTypes<D['optionalTargets']>>,
        ...ActionTarget<TargetTypes<D['targets']> | TargetTypes<D['optionalTargets']>>[],
      ];
    }
  : D extends { optionalTargets: readonly string[] }
    ? { targets?: ActionTarget<TargetTypes<D['optionalTargets']>>[] }
    : { targets?: EventInput['targets'] };
/** The `changes` a catalogue entry requires or allows. */
export type ActionChanges<D extends ActionDefinition> = D extends { changes: true }
  ? { changes: NonNullable<EventInput['changes']> }
  : { changes?: EventInput['changes'] };
/** The event a typed audit takes for one catalogue entry: its targets and changes are required as declared. */
export type ActionEvent<D extends ActionDefinition> = Omit<EventFields, 'action' | 'targets' | 'changes'> &
  ActionTargets<D> &
  ActionChanges<D> & { [key: string]: unknown };
/** The event argument of a typed audit: optional when the entry requires nothing. */
export type ActionArgs<D extends ActionDefinition> =
  // `{}` asks whether every field of the event is optional.
  {} extends ActionEvent<D> ? [event?: ActionEvent<D>] : [event: ActionEvent<D>];
/** `audit` restricted to the actions of a catalogue. */
export interface TypedAudit<D extends Record<string, ActionDefinition>> {
  <K extends Extract<keyof D, string>>(action: K, ...event: ActionArgs<D[K]>): string;
  pending: Audit['pending'];
  carrier: Audit['carrier'];
  set: Audit['set'];
  /** The audit it wraps, for an action outside the catalogue. */
  readonly untyped: Audit;
}
export interface TypedAuditOptions {
  /**
   * Check each event against its catalogue entry when it is recorded, and report through the client's `onWarning` an
   * action outside the catalogue, a missing required target type, a target type the entry does not declare, or missing
   * changes (the event is sent as given either way). Defaults to `true` when `process.env.NODE_ENV` exists and is
   * not `production`, otherwise `false`.
   */
  validate?: boolean;
}
function developing(): boolean {
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    return env?.NODE_ENV !== undefined && env.NODE_ENV !== 'production';
  } catch {
    return false;
  }
}
/**
 * Wraps a request's or job's `audit` so TypeScript accepts only the catalogue's actions. For an entry with `targets`,
 * the compiler requires a `targets` array and accepts only the declared types (`targets` and `optionalTargets`); for
 * `changes: true` it requires a `changes` array. It cannot see whether each declared type is present or the array is
 * empty: in development the runtime check reports that, and undeclared target types, through `onWarning`. It never
 * throws.
 *
 * ```ts
 * const audit = typedAudit(c.var.audit, actions);
 * audit('booking.cancelled', { targets: [{ type: 'booking', id: booking.id }] });
 * audit('booking.canceled'); // TypeScript error: not in the catalogue
 * ```
 */
export function typedAudit<D extends Record<string, ActionDefinition>>(
  audit: Audit,
  actions: ActionCatalogue<D>,
  options: TypedAuditOptions = {},
): TypedAudit<D> {
  const validate = options.validate ?? developing();
  const warn = (warning: LogbirdWarning) => {
    try {
      (Reflect.get(audit, auditWarn) as ((warning: LogbirdWarning) => void) | undefined)?.(warning);
    } catch {
      // A warning never fails a capture.
    }
  };
  const check = (action: string, event: Partial<EventInput> | undefined) => {
    if (!actions.has(action)) {
      warn({ code: 'action_unknown', field: 'action', action: action.slice(0, 200) });
      return;
    }
    const definition = actions.definitions[action] as ActionDefinition;
    const targets = event?.targets;
    const present = new Set<unknown>();
    if (Array.isArray(targets)) {
      for (let index = 0; index < Math.min(targets.length, INDEXED_TARGETS); index++) present.add(targets[index]?.type);
    }
    const missing = (definition.targets ?? []).filter((type) => !present.has(type));
    if (missing.length) warn({ code: 'action_targets_missing', field: 'targets', action, missing });
    if (definition.targets || definition.optionalTargets) {
      const allowed = new Set<unknown>([...(definition.targets ?? []), ...(definition.optionalTargets ?? [])]);
      const unexpected = [...present].filter((type) => !allowed.has(type)).map((type) => String(type).slice(0, 64));
      if (unexpected.length) warn({ code: 'action_targets_unexpected', field: 'targets', action, unexpected });
    }
    const changes = event?.changes;
    if (definition.changes === true && !(Array.isArray(changes) && changes.length))
      warn({ code: 'action_changes_missing', field: 'changes', action });
  };
  const typed = ((action: string, event?: Partial<EventInput>) => {
    if (validate) {
      try {
        check(String(action), event);
      } catch {
        // An unreadable event is reported by audit() itself.
      }
    }
    return audit(action, event);
  }) as unknown as TypedAudit<D>;
  return Object.assign(typed, { pending: audit.pending, carrier: audit.carrier, set: audit.set, untyped: audit });
}
