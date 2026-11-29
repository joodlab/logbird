import type { ActionCatalogue, ActionDefinition } from './actions';
import { getCaptureQueue } from './capture-queue';
import { LogbirdError, safeDiagnostic } from './errors';
import { checkEventBounds } from './event-bounds';
import { type EntityId, type EventClient, type EventGeo, type EventInput, type Logbird, uuidv7 } from './index';
import type { LogbirdWarning } from './party-warnings';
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
/**
 * Captures the request's correlation once and returns the request-scoped `audit` function. The operation and request
 * ids follow `useOperationHeader` and `useRequestIdHeader`. The trace id comes from a well-formed inbound `traceparent`
 * header (W3C Trace Context). Any caller can send one, so a trace id is a correlation hint, not identity, and a
 * `trace:` search should be read that way; an ingress that must not trust it should strip or overwrite the header.
 */
export async function createAudit<C>(options: CaptureOptions<C>, context: C, request: Request): Promise<Audit> {
  return requestAudit(options, context, request);
}
async function requestAudit<C>(options: CaptureOptions<C>, context: C, request: Request, parentEventId?: string): Promise<Audit> {
  if (typeof window !== 'undefined') throw new LogbirdError('capture_server_only');
  // A correlation id is used whole or not at all (#206): cutting two long ids to 256 characters could make them one.
  // Longer than 256 means ignored, with the usual generated fallback, as in the ASP.NET Core integration.
  const header = (name: string) => {
    const value = request.headers.get(name);
    return value && value.length <= 256 ? value : undefined;
  };
  const trace = request.headers.get('traceparent')?.match(/^([\da-f]{2})-([\da-f]{32})-([\da-f]{16})-[\da-f]{2}$/);
  return capture(options, context, {
    action: '',
    executor: { type: 'api' },
    context: {
      // Inbound correlation headers are used only when the application opts in (#321): any caller can send them. Only
      // `true` opts in, so a value wired from an environment variable (the string 'false') fails closed.
      operationId: (options.useOperationHeader === true ? header('x-logbird-operation') : undefined) ?? uuidv7(),
      requestId: (options.useRequestIdHeader === true ? header('x-request-id') : undefined) ?? uuidv7(),
      // W3C Trace Context, as in the ASP.NET Core integration: version ff is forbidden, an all-zero trace or parent id is
      // invalid.
      traceId: trace && trace[1] !== 'ff' && trace[2] !== '0'.repeat(32) && trace[3] !== '0'.repeat(16) ? trace[2] : undefined,
      userAgent: request.headers.get('user-agent')?.slice(0, 1024) ?? undefined,
      // Edge headers are read only for a preset the application named (any other value fails closed).
      geo: typeof options.geo === 'string' ? edgeGeo(options.geo, request.headers) : undefined,
      parentEventId,
    },
  });
}
const COUNTRY = /^[A-Z]{2}$/;
function edgeGeo(preset: string, headers: Headers): EventGeo | undefined {
  const country = (name: string) => {
    const value = headers.get(name)?.trim().toUpperCase();
    // XX: unknown, T1: Tor (Cloudflare). Neither is a country.
    return value && COUNTRY.test(value) && value !== 'XX' && value !== 'T1' ? value : undefined;
  };
  const text = (name: string): string | undefined => {
    const value = headers.get(name);
    let decoded = '';
    try {
      decoded = value ? decodeURIComponent(value).trim() : '';
    } catch {
      // Not valid percent-encoding: no value.
      decoded = '';
    }
    // Used whole or not at all, like the correlation ids.
    return decoded && decoded.length <= 128 ? decoded : undefined;
  };
  let geo: EventGeo;
  if (preset === 'cloudflare') geo = { country: country('cf-ipcountry') };
  else if (preset === 'vercel')
    geo = { country: country('x-vercel-ip-country'), region: text('x-vercel-ip-country-region'), city: text('x-vercel-ip-city') };
  else return;
  const present = Object.fromEntries(Object.entries(geo).filter(([, value]) => value !== undefined)) as EventGeo;
  return Object.keys(present).length ? present : undefined;
}
const auditWarn = Symbol.for('@logbird/sdk/audit-warn/v1');
const auditCount = Symbol.for('@logbird/sdk/audit-count/v1');
const SCOPE_PARTIES = ['actor', 'impersonator', 'tenant'] as const;
/** Fills what the event leaves out from the scope captured when audit() was called. */
function applyScope(scope: AuditScope, event: Partial<EventInput>): Partial<EventInput> {
  const out: Partial<EventInput> = { ...event };
  for (const field of SCOPE_PARTIES) if (!Object.hasOwn(event, field) && Object.hasOwn(scope, field)) out[field] = scope[field] as never;
  // An event that sets `metadata` or `context` to a non-object keeps its own value: the event's fields win.
  if (scope.metadata && (!Object.hasOwn(event, 'metadata') || (event.metadata && typeof event.metadata === 'object')))
    out.metadata = { ...scope.metadata, ...event.metadata };
  if (scope.context && (!Object.hasOwn(event, 'context') || (event.context && typeof event.context === 'object')))
    out.context = { ...scope.context, ...event.context };
  return out;
}
function capture<C>(options: CaptureOptions<C>, context: C, envelope: EventInput): Audit {
  const queue = getCaptureQueue(options.client);
  const local = new Set<Promise<unknown>>();
  let scope: AuditScope = {};
  let recorded = 0;
  function register<T>(promise: Promise<T>): Promise<T> {
    local.add(promise);
    const remove = () => {
      local.delete(promise);
    };
    void promise.then(remove, remove);
    return promise;
  }
  async function resolve(event: Partial<EventInput>, carrierOnly = false): Promise<EventInput> {
    const merged: EventInput = { ...envelope, ...event, action: event.action ?? '', context: { ...envelope.context, ...event.context } };
    const fields = carrierOnly
      ? (['actor', 'impersonator', 'tenant', 'requestId', 'operationId'] as const)
      : (['actor', 'impersonator', 'tenant', 'executor', 'ip', 'requestId', 'operationId', 'geo'] as const);
    await Promise.all(
      fields.map(async (field) => {
        const inContext = field === 'ip' || field === 'requestId' || field === 'operationId' || field === 'geo';
        const overrides = inContext ? event.context : event;
        if (overrides && Object.hasOwn(overrides, field)) return;
        // A geo preset is a string, read from the headers once in createAudit.
        const resolver = options[field] as Resolver<C, unknown> | string | undefined;
        if (typeof resolver !== 'function') return;
        const target = inContext ? merged.context! : merged;
        try {
          const value = await resolver(context);
          // Missing correlation (and geo) resolvers retain the request's fallback.
          if (value !== undefined || (field !== 'requestId' && field !== 'operationId' && field !== 'geo')) target[field] = value;
        } catch {
          delete target[field];
          queue.notify(options.onError, new LogbirdError('capture_resolver_failed'));
        }
      }),
    );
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
    const task = queue.defer(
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
      (error) => queue.notify(options.onError, error),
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
      const parent = scoped.context?.parentEventId;
      const event = await resolve({ ...parties, context: { ...(parent === undefined ? {} : { parentEventId: parent }), ...correlation } }, true);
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
  audit.carrier = (partial = {}) => register(prepareCarrier(partial));
  audit.set = (partial) => {
    try {
      if (!partial || typeof partial !== 'object') return;
      // Every value is read once, here: what the caller changes on its objects later reaches no later event.
      const next: AuditScope = { ...scope };
      for (const field of SCOPE_PARTIES) {
        if (Object.hasOwn(partial, field)) {
          const value = partial[field];
          checkEventBounds(value);
          next[field] = value as never;
        }
      }
      const metadata = partial.metadata;
      if (metadata && typeof metadata === 'object') {
        checkEventBounds(metadata);
        next.metadata = { ...scope.metadata, ...metadata };
      }
      const extra = partial.context;
      if (extra && typeof extra === 'object') {
        checkEventBounds(extra);
        const { operationId: _operation, requestId: _request, traceId: _trace, ...rest } = extra;
        next.context = { ...scope.context, ...rest };
      }
      scope = next;
    } catch {
      queue.notify(options.onError, new LogbirdError('capture_failed'));
    }
  };
  Object.defineProperty(audit, auditWarn, { value: (warning: LogbirdWarning) => queue.warn?.(warning) });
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
    impersonator: options.impersonator ?? carrier?.impersonator,
    tenant: options.tenant ?? carrier?.tenant,
    executor: {
      type: 'worker',
      id: executor?.id ?? job.queueName ?? 'worker',
      name: executor?.name ?? job.name,
      jobId: job.id === undefined ? undefined : String(job.id),
      attempt: (job.attemptsMade ?? 0) + 1,
    },
    context: {
      operationId: carrier?.operationId ?? uuidv7(),
      requestId: carrier?.requestId,
      traceId: carrier?.traceId,
      parentEventId: carrier?.parentEventId,
    },
  });
}
export async function shutdown(options: Pick<CaptureOptions<unknown>, 'client' | 'onError'>): Promise<void> {
  await options.client.shutdown().catch((error) => {
    report(options.onError, error, options.client);
    throw error;
  });
}

// --- The automatic request event -------------------------------------------------------------------------------------

/** The automatic request event of an adapter: one `http.<method>` event per tracked request. */
export interface AutoTrackOptions<C> {
  /** Methods tracked. Defaults to POST, PUT, PATCH and DELETE. */
  methods?: string[];
  /** Return `true` to send no request event. Runs after the handler, or before it with `asParent`. */
  skip?: (context: C) => boolean;
  /**
   * Allocate the request event's id when the request starts and make it the `context.parentEventId` of the request's
   * other events (those that set none themselves), so the console's operation tree shows the request with its actions
   * under it. The request event is still sent at the end, dated when the request started. Defaults to `false`.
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
export interface RequestCapture {
  audit: Audit;
  /**
   * Sends the request event (when this request is tracked) with its path, status, duration, error summary and the
   * number of events the request recorded. Call it once, after the handler. Never throws.
   */
  finish(result: { status: number; path: string; error?: unknown }): void;
}
const DEFAULT_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];
const monotonic = (): number => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

function own(error: unknown, key: string): unknown {
  try {
    return (error as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}
/** The safe summary of a thrown value: its name, and a `code` and HTTP `status` when it has them. */
export function summarizeError(error: unknown, includeMessage = false): RequestErrorSummary {
  const summary: RequestErrorSummary = { name: 'Error' };
  if (error === null || typeof error !== 'object') return summary;
  const name = own(error, 'name');
  let constructorName: unknown;
  try {
    constructorName = Object.getPrototypeOf(error)?.constructor?.name;
  } catch {
    // A hostile prototype: keep the plain name.
  }
  // A subclass that does not set `name` (Hono's HTTPException) is named by its constructor.
  const chosen = typeof name === 'string' && name && name !== 'Error' ? name : constructorName;
  if (typeof chosen === 'string' && chosen && chosen !== 'Object' && chosen.length <= 128) summary.name = chosen;
  const code = own(error, 'code');
  if ((typeof code === 'string' && code && code.length <= 128) || (typeof code === 'number' && Number.isFinite(code))) summary.code = code;
  const status = own(error, 'status') ?? own(error, 'statusCode');
  if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) summary.status = status;
  if (includeMessage) {
    const message = own(error, 'message');
    if (typeof message === 'string' && message) summary.message = message.slice(0, 256);
  }
  return summary;
}

/**
 * For adapters: captures the request like `createAudit` and prepares its automatic request event. With
 * `autoTrack.asParent`, the request event's id is the default `parentEventId` of the request's other events.
 */
export async function captureRequest<C>(
  options: CaptureOptions<C>,
  context: C,
  request: Request,
  autoTrack?: AutoTrackOptions<C>,
): Promise<RequestCapture> {
  const started = monotonic();
  const startedAt = new Date().toISOString();
  const method = request.method.toUpperCase();
  const tracked = autoTrack ? (autoTrack.methods ?? DEFAULT_METHODS).map((m) => m.toUpperCase()).includes(method) : false;
  const action = `http.${method.toLowerCase()}`;
  let skipped = false;
  let parentId: string | undefined;
  if (tracked && autoTrack?.asParent === true) {
    try {
      // Decided before the handler, so no event points at a request event that is never sent.
      skipped = autoTrack.skip?.(context) === true;
    } catch {
      skipped = true;
      report(options.onError, new LogbirdError('capture_failed'), options.client, action);
    }
    if (!skipped) parentId = uuidv7();
  }
  const audit = await requestAudit(options, context, request, parentId);
  let finished = false;
  return {
    audit,
    finish(result) {
      if (finished || !tracked || skipped || !autoTrack) return;
      finished = true;
      try {
        if (!parentId && autoTrack.skip?.(context)) return;
        const events = Reflect.get(audit, auditCount) as number;
        const status = result.status;
        const failed = result.error !== undefined && result.error !== null;
        audit(action, {
          ...(parentId ? { id: parentId, occurredAt: startedAt } : {}),
          outcome: failed || status >= 400 ? 'failure' : 'success',
          // The request event is the root of its tree, never a child of what set() pointed later events at.
          ...(parentId ? { context: { parentEventId: undefined } } : {}),
          metadata: {
            path: result.path,
            status,
            durationMs: Math.round(monotonic() - started),
            events,
            ...(failed ? { error: summarizeError(result.error, autoTrack.includeErrorMessage === true) } : {}),
          },
        });
      } catch {
        report(options.onError, new LogbirdError('capture_failed'), options.client, action);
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
  ? { targets: ActionTarget<TargetTypes<D['targets']> | TargetTypes<D['optionalTargets']>>[] }
  : D extends { optionalTargets: readonly [string, ...string[]] }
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
  // biome-ignore lint/complexity/noBannedTypes: `{}` asks whether every field of the event is optional.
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
   * Check each event against its catalogue entry when it is recorded, and report what is missing through the client's
   * `onWarning` (the event is sent as given either way). Defaults to `true` when `process.env.NODE_ENV` exists and is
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
 * Wraps a request's or job's `audit` so TypeScript accepts only the catalogue's actions, with the targets and changes
 * each declares. In development it also checks events at runtime and warns through `onWarning`; it never throws.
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
    const present = new Set(Array.isArray(targets) ? targets.map((target) => target?.type) : []);
    const missing = (definition.targets ?? []).filter((type) => !present.has(type));
    if (missing.length) warn({ code: 'action_targets_missing', field: 'targets', action, missing });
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
