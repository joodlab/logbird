/**
 * Building blocks for durable producers such as `@logbird/outbox`: freeze an event into the exact bytes to store, then
 * make one delivery attempt with those bytes and learn what Logbird answered for each event. Nothing here queues or
 * retries; the caller owns both.
 */
import { canonicalDecimal, parseJsonExact, rawJsonText } from '@logbird/contracts/json';
import { acknowledge } from './acknowledgement';
import { LogbirdError, safeDiagnostic } from './errors';
import { checkEventBounds, stringifyEvent } from './event-bounds';
import { type EventInput, type IngestRejectionCode, uuidv7 } from './index';
import { createRedactor, type RedactionOptions } from './redaction';
import { ACKNOWLEDGEMENT_BYTES, cancelBody, isRedirect, readJson, retryAfterSeconds } from './response';
import { SDK_VERSION } from './version';

/** The server's limits for one event, and for one request with its `{"events":[…]}` envelope. */
const MAX_EVENT_BYTES = 256 * 1024;
export const MAX_REQUEST_BYTES = 5 * 1024 * 1024;
const MAX_ID_LENGTH = 256;

/** An event as it will be sent on every attempt. `body` is its JSON text; never rebuild it from the event. */
export interface PreparedEvent {
  readonly id: string;
  readonly body: string;
}

export interface PrepareOptions {
  /** Merged under each event, as in `LogbirdOptions.defaults`. */
  defaults?: Partial<EventInput>;
  /** Defaults to the built-in secret rules, as in `LogbirdOptions.redaction`. */
  redaction?: false | RedactionOptions;
  /** Reports redaction rules that match protected identifiers. */
  onError?: (error: LogbirdError) => void;
}

/**
 * Returns a function that fixes an event's id, time and redacted JSON once. It throws a `LogbirdError` for an event
 * Logbird would refuse for its size, its id or a missing action, so the caller learns before storing it.
 */
export function eventPreparer(options: PrepareOptions = {}): (event: EventInput) => PreparedEvent {
  const { defaults, redaction } = options;
  if (defaults) checkEventBounds(defaults);
  const serialize = redaction === false ? stringifyEvent : createRedactor(redaction, options.onError);
  return (event) => {
    let body: string;
    let id: string;
    try {
      checkEventBounds(event);
      const supplied: unknown = event.id ?? defaults?.id ?? uuidv7();
      if (typeof supplied !== 'string') throw new LogbirdError('event_invalid');
      id = supplied.trim();
      // The server refuses these ids, and Postgres cannot store NUL or an unpaired surrogate.
      if (!id || id.length > MAX_ID_LENGTH || id.includes('\0') || /[\uD800-\uDFFF]/u.test(id)) throw new LogbirdError('event_invalid');
      body = serialize({
        ...defaults,
        ...event,
        id,
        occurredAt: event.occurredAt ?? defaults?.occurredAt ?? new Date().toISOString(),
        context: { ...defaults?.context, ...event.context },
        metadata: { ...defaults?.metadata, ...event.metadata },
      });
      const sent = JSON.parse(body) as Partial<EventInput>;
      if (sent.id !== id || typeof sent.action !== 'string' || !sent.action.trim()) throw new LogbirdError('event_invalid');
    } catch (error) {
      throw safeDiagnostic(error, 'event_invalid');
    }
    if (new TextEncoder().encode(body).length > MAX_EVENT_BYTES) throw new LogbirdError('event_too_large');
    return { id, body };
  };
}

/**
 * What one attempt established for one event. Only an answer from Logbird that names the event settles it: everything
 * else is `unsettled`, may already be stored, and is safe to send again with the same bytes.
 */
export type DeliveryOutcome =
  | { state: 'delivered'; /** Ingest warning codes, `adjusted` for a warning without one. */ warnings: string[] }
  | { state: 'rejected'; /** Absent for a code this SDK does not know. */ code?: IngestRejectionCode }
  | { state: 'unsettled' };

export interface DeliveryAttempt {
  /** One outcome per event, by position. */
  outcomes: DeliveryOutcome[];
  /** Why at least one event is unsettled. */
  failure?: LogbirdError;
  /** The server's `Retry-After`, when it sent one. */
  retryAfterMs?: number;
}

export interface DeliverOptions {
  endpoint: string;
  /** An ingest key. */
  apiKey: string;
  /** Bounds the whole attempt, response included. */
  timeoutMs: number;
}

/** Sends the events in one request, once. Never throws for a delivery failure. */
export async function deliverEvents(options: DeliverOptions, events: readonly PreparedEvent[]): Promise<DeliveryAttempt> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  let status = 0;
  let retryAfterMs: number | undefined;
  const attempt = (failure: LogbirdError | undefined, ack?: ReturnType<typeof acknowledge>): DeliveryAttempt => {
    const warnings = new Map<number, string[]>();
    for (const { index, ingestCode } of ack?.warnings ?? []) warnings.set(index, [...(warnings.get(index) ?? []), ingestCode ?? 'adjusted']);
    const outcomes = events.map((_, index): DeliveryOutcome => {
      if (ack?.delivered?.has(index)) return { state: 'delivered', warnings: warnings.get(index) ?? [] };
      const code = ack?.rejected.get(index);
      // The server stopped checking before it reached this event. It says nothing about the event itself.
      if (!ack?.rejected.has(index) || code === 'unverified_after_parse_failure') return { state: 'unsettled' };
      return { state: 'rejected', code };
    });
    const settled = outcomes.every(({ state }) => state !== 'unsettled');
    return { outcomes, failure: settled ? undefined : (failure ?? new LogbirdError('ingest_unacknowledged', { status })), retryAfterMs };
  };
  try {
    const response = await fetch(`${options.endpoint.replace(/\/$/, '')}/v1/events`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        'Content-Type': 'application/json',
        'X-Logbird-SDK': `typescript/${SDK_VERSION}`,
        'Logbird-Retry': 'subset',
      },
      body: `{"events":[${events.map(({ body }) => body).join(',')}]}`,
      signal,
    });
    ({ status } = response);
    const seconds = retryAfterSeconds(response.headers);
    if (seconds !== undefined && seconds >= 0) retryAfterMs = seconds * 1000;
    if (isRedirect(response, status) || (!response.ok && status !== 503)) {
      void cancelBody(response);
      return attempt(new LogbirdError(isRedirect(response, status) ? 'ingest_redirect' : 'ingest_http_error', { status }));
    }
    const result = await readJson(response, ACKNOWLEDGEMENT_BYTES, signal, status);
    const ack = acknowledge(
      result,
      events.map(({ id }) => id),
      status === 503,
    );
    if (status !== 503) return attempt(undefined, ack);
    const { error } = (result ?? {}) as { error?: { code?: 'ingest_pending' | 'ingest_unavailable' } };
    return attempt(new LogbirdError('ingest_http_error', { status, serverCode: error?.code }), ack);
  } catch (error) {
    return attempt(signal.aborted ? new LogbirdError('ingest_timeout', { status }) : safeDiagnostic(error, 'ingest_request_failed'));
  }
}

function canonical(value: unknown): string {
  const number = rawJsonText(value);
  if (number !== null) return canonicalDecimal(number) ?? number;
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const members = Object.entries(value).map(([key, member]) => `${JSON.stringify(key)}:${canonical(member)}`);
  return `{${members.sort().join(',')}}`;
}

/**
 * Whether a stored `payload` (from `readAuditEvent`) holds the same values as the body that was sent. Key order and
 * number spelling are ignored, as they are for the server's own identity check.
 */
export function samePayload(body: string, payload: unknown): boolean {
  return canonical(parseJsonExact(body)) === canonical(payload);
}
