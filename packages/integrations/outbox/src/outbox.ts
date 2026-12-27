import { randomUUID } from 'node:crypto';
import { type EventInput, LogbirdError, type RedactionOptions } from '@logbird/sdk';
import { type DeliveryAttempt, deliverEvents, eventPreparer, MAX_REQUEST_BYTES, type PreparedEvent, samePayload } from '@logbird/sdk/delivery';
import { readAuditEvent, readHistoryHorizon } from '@logbird/sdk/read';
import { type CaptureHealth, type HealthFacts, judgeHealth } from './health';
import { DEFAULT_TABLE, OutboxError, parseTable, requireTransaction, run, type SqlClient } from './sql';

const MAX_BATCH = 1000;
const MAX_BACKOFF_MS = 5 * 60_000;
const LEASE_MARGIN_MS = 30_000;

export interface OutboxOptions {
  /** Used by everything except `enqueue`, which runs on the transaction you pass it. A `Pool` or a Prisma client. */
  db: SqlClient;
  /** Needed to drain and reconcile. A process that only enqueues can leave both out. */
  endpoint?: string;
  /** An ingest key. */
  apiKey?: string;
  /** Names this outbox in health reports. Defaults to the table name. */
  name?: string;
  /** Defaults to `logbird_outbox`. May include a schema. */
  table?: string;
  /** Merged under each event when it is enqueued. */
  defaults?: Partial<EventInput>;
  /** Applied when the event is enqueued, so the table holds only redacted JSON. Defaults to the SDK's rules. */
  redaction?: false | RedactionOptions;
  /** Reports redaction rules that match protected identifiers. */
  onError?: (error: LogbirdError) => void;
  /** Events per request, 1 to 1000. Defaults to 100. */
  batchSize?: number;
  /** Bounds one delivery request. Defaults to 30 seconds. */
  requestTimeoutMs?: number;
  /** How long a crashed drain keeps its events from others. Defaults to the request timeout plus 30 seconds. */
  leaseMs?: number;
  /** Backlog ages at which `health()` warns (300 seconds) and turns critical (1800 seconds). */
  health?: Partial<CaptureHealth['thresholds']>;
}

export type OutboxState = 'pending' | 'delivered' | 'rejected';

export interface OutboxEvent {
  id: string;
  /** Position for `after`. */
  seq: string;
  state: OutboxState;
  createdAt: string;
  attempts: number;
  lastAttemptAt: string | null;
  /** When a pending event is next due, or when its current lease expires. */
  availableAt: string;
  lastError: string | null;
  lastStatus: number | null;
  settledAt: string | null;
  warnings: string[];
  rejectCode: string | null;
  resolvedAt: string | null;
  correctedBy: string | null;
  dismissReason: string | null;
}

export interface ListOptions {
  state?: OutboxState;
  /** 1 to 1000. Defaults to 100. */
  limit?: number;
  /** The `seq` of the last event of the previous page. */
  after?: string;
}

export interface DrainOptions {
  /** Stops before the next request. A request in progress finishes, so its receipts are kept. */
  signal?: AbortSignal;
}

export interface DrainSummary {
  requests: number;
  delivered: number;
  rejected: number;
  /** Answers that left an event pending. An event tried twice counts twice. */
  unsettled: number;
  /** `failure`: a request settled nothing, so the rest of the backlog was left for a later drain. */
  stopped: 'empty' | 'failure' | 'signal';
  /** The last delivery failure of this drain. */
  failure?: { code: string; status: number | null };
}

export interface ReconcileOptions {
  /** A project-wide read key. */
  readKey: string;
  /** Delivered events to check, 1 to 1000. Each one is a read request. Defaults to 100. */
  limit?: number;
  /** `next` from the previous report. */
  after?: string;
}

export interface ReconcileReport {
  checked: number;
  /** Stored in Logbird with the same content. */
  matched: number;
  /** Has a receipt, but Logbird returned nothing for the id. */
  missing: string[];
  /** Not found and older than the project's retention period, so probably deleted by it. */
  expired: string[];
  /** Stored with other content. */
  different: string[];
  /** Found, but this key may not read the original document. */
  unverifiable: string[];
  /** Pass as `after` to continue. Null when every delivered event was checked. */
  next: string | null;
}

export interface Outbox {
  /**
   * Stores events in your open transaction: they exist if and only if it commits. Throws (so your transaction fails)
   * for an event Logbird would refuse for its size or id, and for an id already used with other content. Returns the ids.
   */
  enqueue(transaction: SqlClient, ...events: EventInput[]): Promise<string[]>;
  /** Stores events on their own, for something with no business write, such as a denied request. */
  enqueueStandalone(...events: EventInput[]): Promise<string[]>;
  /** Sends due events until none is left, a request settles nothing, or `signal` aborts. Safe to run concurrently. */
  drain(options?: DrainOptions): Promise<DrainSummary>;
  /** Reads the backlog. Throws when the database cannot answer: treat that as unknown, never as healthy. */
  health(): Promise<CaptureHealth>;
  /** Events and their delivery state, in the order they were stored. Never includes the content. */
  list(options?: ListOptions): Promise<OutboxEvent[]>;
  /** One event with the exact JSON text that is sent. */
  get(id: string): Promise<(OutboxEvent & { body: string }) | null>;
  /** Reads delivered events back from Logbird and compares them. Changes nothing. */
  reconcile(options: ReconcileOptions): Promise<ReconcileReport>;
  /**
   * Sends settled events again with their original id and bytes, for example after a `missing` report. An event that is
   * already stored is not duplicated. Returns the ids requeued. Skips pending and corrected events.
   */
  requeue(ids: readonly string[]): Promise<string[]>;
  /**
   * Replaces a rejected event with a corrected one under a new id. The original row and bytes stay, marked with the new
   * id. The correction links to the original through `context.parentEventId` unless it sets its own. Returns the new id.
   */
  correct(id: string, event: EventInput): Promise<string>;
  /** Accepts that rejected events will not reach Logbird, with a reason. The rows stay. Returns the ids dismissed. */
  dismiss(ids: readonly string[], reason: string): Promise<string[]>;
  /** Deletes at most `limit` (10,000) receipts settled before a time. Never deletes pending or rejected events. */
  prune(options: { deliveredBefore: Date; limit?: number }): Promise<number>;
}

interface Claimed extends PreparedEvent {
  seq: string;
  attempts: number;
}

type Row = Omit<OutboxEvent, 'warnings'> & { warnings: string | null; body: string };

const EVENT_COLUMNS = `seq::text AS "seq", id, state, created_at AS "createdAt", attempts, last_attempt_at AS "lastAttemptAt",
  available_at AS "availableAt", last_error AS "lastError", last_status AS "lastStatus", settled_at AS "settledAt", warnings,
  reject_code AS "rejectCode", resolved_at AS "resolvedAt", corrected_by AS "correctedBy", dismiss_reason AS "dismissReason"`;

function present<R extends Omit<Row, 'body'>>(row: R) {
  const time = (value: string | null) => (value === null ? null : new Date(value).toISOString());
  return {
    ...row,
    createdAt: new Date(row.createdAt).toISOString(),
    availableAt: new Date(row.availableAt).toISOString(),
    lastAttemptAt: time(row.lastAttemptAt),
    settledAt: time(row.settledAt),
    resolvedAt: time(row.resolvedAt),
    warnings: row.warnings?.split(',') ?? [],
  };
}

/** Exponential from one second, at most five minutes, with jitter. A server's Retry-After replaces the exponent. */
function retryDelayMs(attempts: number, retryAfterMs?: number): number {
  const base = Math.min(MAX_BACKOFF_MS, retryAfterMs ?? 1000 * 2 ** Math.min(attempts - 1, 20));
  return Math.round(base * (1 + Math.random() / 4));
}

function integer(value: number, name: string, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max)
    throw new OutboxError('options_invalid', `${name} must be a whole number from ${min} to ${max}`);
  return value;
}

export function createOutbox(options: OutboxOptions): Outbox {
  const { db, endpoint, apiKey } = options;
  const { name, quoted: table } = parseTable(options.table ?? DEFAULT_TABLE);
  const batchSize = integer(options.batchSize ?? 100, 'batchSize', 1, MAX_BATCH);
  const timeoutMs = integer(options.requestTimeoutMs ?? 30_000, 'requestTimeoutMs', 1, 300_000);
  const leaseMs = integer(options.leaseMs ?? timeoutMs + LEASE_MARGIN_MS, 'leaseMs', timeoutMs + 1000, 3_600_000);
  const warnAfterSeconds = integer(options.health?.warnAfterSeconds ?? 300, 'health.warnAfterSeconds', 1, 31_536_000);
  const criticalAfterSeconds = integer(
    options.health?.criticalAfterSeconds ?? Math.max(1800, warnAfterSeconds),
    'health.criticalAfterSeconds',
    warnAfterSeconds,
    31_536_000,
  );
  const prepare = eventPreparer({ defaults: options.defaults, redaction: options.redaction, onError: options.onError });

  async function insert(client: SqlClient, events: EventInput[]): Promise<string[]> {
    const prepared = events.map(prepare);
    const unique = new Map<string, PreparedEvent>();
    const conflict = (id: string) => new OutboxError('id_conflict', `Event id ${JSON.stringify(id)} is already used with different content`);
    for (const event of prepared) {
      if ((unique.get(event.id) ?? event).body !== event.body) throw conflict(event.id);
      unique.set(event.id, event);
    }
    if (!unique.size) return [];
    const input = JSON.stringify([...unique.values()]);
    const stored = await run<{ id: string }>(
      client,
      `result AS (
        INSERT INTO ${table} (id, body) SELECT id, body FROM json_to_recordset($1::text::json) AS e(id text, body text)
        ON CONFLICT (id) DO NOTHING RETURNING id
      )`,
      [input],
    );
    if (stored.length < unique.size) {
      // The same event again is a no-op. Anything else must not be lost silently.
      const known = await run<{ id: string; body: string }>(
        client,
        `result AS (SELECT id, body FROM ${table} WHERE id IN (SELECT json_array_elements_text($1::text::json)))`,
        [JSON.stringify([...unique.keys()])],
      );
      const bodies = new Map(known.map(({ id, body }) => [id, body]));
      for (const { id, body } of unique.values()) if (bodies.get(id) !== body) throw conflict(id);
    }
    return prepared.map(({ id }) => id);
  }

  /**
   * Leases the due events that fit one request. SKIP LOCKED keeps concurrent drains apart. An event that was part of
   * three requests, the last one refused with a status its own content can cause, takes a whole request: otherwise one
   * such event would hold back every event sent with it.
   */
  function claim(token: string, limit: number): Promise<Claimed[]> {
    return run<Claimed>(
      db,
      `due AS (
        SELECT seq, available_at,
          CASE WHEN attempts >= 3 AND last_status IN (400, 403, 422, 500) THEN $4::text::int ELSE octet_length(body) + 1 END AS bytes
        FROM ${table}
        WHERE state = 'pending' AND available_at <= now() ORDER BY available_at, seq LIMIT $1::text::int FOR UPDATE SKIP LOCKED
      ), sized AS (
        SELECT seq, sum(bytes) OVER (ORDER BY available_at, seq) AS total FROM due
      ), result AS (
        UPDATE ${table} o SET lease_token = $2::text, available_at = now() + $3::text::int * interval '1 millisecond',
          attempts = attempts + 1, last_attempt_at = now()
        FROM sized WHERE o.seq = sized.seq AND sized.total <= $4::text::int
        RETURNING o.seq::text AS seq, o.id, o.body, o.attempts
      )`,
      [String(limit), token, String(leaseMs), String(MAX_REQUEST_BYTES - '{"events":[]}'.length)],
    );
  }

  async function settle(token: string, claimed: Claimed[], attempt: DeliveryAttempt, retryNow: boolean): Promise<void> {
    const { failure, retryAfterMs } = attempt;
    const code = failure?.serverCode ?? failure?.code ?? null;
    const results = claimed.map(({ seq, attempts }, index) => {
      const outcome = attempt.outcomes[index];
      if (outcome?.state === 'delivered') return { seq, state: 'delivered', warnings: outcome.warnings.join(',') || null };
      if (outcome?.state === 'rejected') return { seq, state: 'rejected', reject: outcome.code ?? 'unknown' };
      return { seq, state: 'pending', error: code, status: failure?.status, delay: retryNow ? 0 : retryDelayMs(attempts, retryAfterMs) };
    });
    // A receipt is a fact even when the lease expired first. Any other result counts only while the lease is ours.
    await run(
      db,
      `result AS (
        UPDATE ${table} o SET state = r.state, lease_token = NULL, last_error = r.error, last_status = r.status, reject_code = r.reject,
          warnings = r.warnings, settled_at = CASE WHEN r.state <> 'pending' THEN now() END,
          available_at = now() + coalesce(r.delay, 0) * interval '1 millisecond'
        FROM json_to_recordset($1::text::json)
          AS r(seq bigint, state text, error text, status int, reject text, warnings text, delay int)
        WHERE o.seq = r.seq AND ((o.state = 'pending' AND o.lease_token = $2::text) OR (r.state = 'delivered' AND o.state <> 'delivered'))
        RETURNING o.id
      )`,
      [JSON.stringify(results), token],
    );
  }

  function delivery() {
    if (!endpoint || !apiKey) throw new OutboxError('delivery_not_configured', 'endpoint and apiKey are required to drain');
    return { endpoint, apiKey, timeoutMs };
  }

  async function changeSettled(set: string, where: string, ids: readonly string[], ...values: string[]): Promise<string[]> {
    const rows = await run<{ id: string }>(
      db,
      `result AS (
        UPDATE ${table} SET ${set} WHERE id IN (SELECT json_array_elements_text($1::text::json)) AND ${where} RETURNING id
      )`,
      [JSON.stringify(ids), ...values],
    );
    return rows.map(({ id }) => id);
  }

  return {
    async enqueue(transaction, ...events) {
      requireTransaction(transaction);
      return insert(transaction, events);
    },
    enqueueStandalone: (...events) => insert(db, events),

    async drain({ signal } = {}) {
      const target = delivery();
      const summary: DrainSummary = { requests: 0, delivered: 0, rejected: 0, unsettled: 0, stopped: 'empty' };
      let limit = batchSize;
      for (;;) {
        if (signal?.aborted) return { ...summary, stopped: 'signal' };
        const token = randomUUID();
        const claimed = await claim(token, limit);
        if (!claimed.length) return summary;
        const attempt = await deliverEvents(target, claimed);
        // A proxy can allow less than Logbird does. Find a size it accepts instead of repeating the refused one.
        const tooLarge = attempt.failure?.status === 413 && claimed.length > 1;
        await settle(token, claimed, attempt, tooLarge);
        summary.requests++;
        for (const { state } of attempt.outcomes) summary[state]++;
        if (attempt.failure) summary.failure = { code: attempt.failure.serverCode ?? attempt.failure.code, status: attempt.failure.status ?? null };
        if (tooLarge) limit = Math.ceil(claimed.length / 2);
        else if (attempt.outcomes.every(({ state }) => state === 'unsettled')) return { ...summary, stopped: 'failure' };
      }
    },

    async health() {
      const [facts] = await run<HealthFacts>(
        db,
        `pending AS MATERIALIZED (
          SELECT created_at, available_at, lease_token, attempts, last_attempt_at, last_error, last_status FROM ${table} WHERE state = 'pending'
        ), rejected AS MATERIALIZED (
          SELECT settled_at, reject_code FROM ${table} WHERE state = 'rejected' AND resolved_at IS NULL
        ), result AS (
          SELECT now() AS now, NOT EXISTS (SELECT FROM ${table}) AS empty,
            count(*) AS pending,
            count(*) FILTER (WHERE attempts = 0) AS never_attempted,
            count(*) FILTER (WHERE lease_token IS NOT NULL AND available_at > now()) AS in_flight,
            count(*) FILTER (WHERE lease_token IS NOT NULL AND available_at <= now()) AS interrupted,
            count(*) FILTER (WHERE lease_token IS NULL AND last_error = 'ingest_pending') AS awaiting_receipt,
            min(created_at) AS oldest_at,
            min(available_at) FILTER (WHERE available_at <= now()) AS ready_since,
            max(last_attempt_at) AS last_attempt_at,
            (SELECT coalesce(json_agg(f ORDER BY f.count DESC, f.code), '[]') FROM (
              SELECT last_error AS code, last_status AS status, count(*) AS count FROM pending WHERE last_error IS NOT NULL GROUP BY 1, 2
            ) f) AS failures,
            (SELECT count(*) FROM rejected) AS rejected,
            (SELECT min(settled_at) FROM rejected) AS oldest_rejected_at,
            (SELECT coalesce(json_agg(c ORDER BY c.count DESC, c.code), '[]') FROM (
              SELECT reject_code AS code, count(*) AS count FROM rejected GROUP BY 1
            ) c) AS codes,
            (SELECT settled_at FROM ${table} WHERE state = 'delivered' ORDER BY settled_at DESC LIMIT 1) AS last_delivered_at
          FROM pending
        )`,
        [],
      );
      // An aggregate without GROUP BY always returns one row.
      return judgeHealth(facts as HealthFacts, options.name ?? name, { warnAfterSeconds, criticalAfterSeconds });
    },

    async list({ state, limit = 100, after = '0' } = {}) {
      const rows = await run<Omit<Row, 'body'>>(
        db,
        `result AS (
          SELECT ${EVENT_COLUMNS} FROM ${table} WHERE seq > $1::text::bigint ${state ? 'AND state = $3::text' : ''} ORDER BY ${table}.seq LIMIT $2::text::int
        )`,
        [after, String(integer(limit, 'limit', 1, MAX_BATCH)), ...(state ? [state] : [])],
      );
      return rows.map(present);
    },

    async get(id) {
      const [row] = await run<Row>(db, `result AS (SELECT ${EVENT_COLUMNS}, body FROM ${table} WHERE id = $1::text)`, [id]);
      return row ? present(row) : null;
    },

    async reconcile({ readKey, limit = 100, after = '0' }) {
      const reader = { endpoint: delivery().endpoint, readKey };
      const rows = await run<{ seq: string; id: string; body: string }>(
        db,
        `result AS (
          SELECT seq::text AS seq, id, body FROM ${table} o WHERE state = 'delivered' AND o.seq > $1::text::bigint ORDER BY o.seq LIMIT $2::text::int
        )`,
        [after, String(integer(limit, 'limit', 1, MAX_BATCH))],
      );
      const report: ReconcileReport = {
        checked: rows.length,
        matched: 0,
        missing: [],
        expired: [],
        different: [],
        unverifiable: [],
        next: rows.length === limit ? (rows.at(-1)?.seq ?? null) : null,
      };
      let cutoff: number | undefined;
      for (const { id, body } of rows) {
        const detail = await readAuditEvent(reader, id);
        if (detail) {
          if (detail.payload === null) report.unverifiable.push(id);
          else if (samePayload(body, detail.payload)) report.matched++;
          else report.different.push(id);
          continue;
        }
        cutoff ??= Date.now() - (await readHistoryHorizon(reader)).retentionDays * 86_400_000;
        const { occurredAt } = JSON.parse(body) as EventInput;
        (new Date(occurredAt ?? Number.NaN).getTime() < cutoff ? report.expired : report.missing).push(id);
      }
      return report;
    },

    requeue: (ids) =>
      changeSettled(
        `state = 'pending', available_at = now(), settled_at = NULL, warnings = NULL, reject_code = NULL, resolved_at = NULL, dismiss_reason = NULL`,
        `state <> 'pending' AND corrected_by IS NULL`,
        ids,
      ),

    async correct(id, event) {
      const corrected = prepare({ ...event, context: { parentEventId: id, ...event.context } });
      if (corrected.id === id) throw new OutboxError('id_conflict', 'A correction needs a new event id');
      // One statement, so the original is marked if and only if the correction is stored.
      const stored = await run<{ id: string }>(
        db,
        `original AS (
          UPDATE ${table} SET resolved_at = now(), corrected_by = $2::text WHERE id = $1::text AND state = 'rejected' AND resolved_at IS NULL RETURNING id
        ), result AS (
          INSERT INTO ${table} (id, body) SELECT $2::text, $3::text FROM original RETURNING id
        )`,
        [id, corrected.id, corrected.body],
      );
      if (!stored.length) throw new OutboxError('not_correctable', `Event ${JSON.stringify(id)} is not an unresolved rejected event`);
      return corrected.id;
    },

    async dismiss(ids, reason) {
      if (!reason.trim()) throw new OutboxError('options_invalid', 'dismiss() needs a reason');
      return changeSettled(`resolved_at = now(), dismiss_reason = $2::text`, `state = 'rejected' AND resolved_at IS NULL`, ids, reason);
    },

    async prune({ deliveredBefore, limit = 10_000 }) {
      const rows = await run<{ count: number }>(
        db,
        `old AS (
          SELECT seq FROM ${table} WHERE state = 'delivered' AND settled_at < $1::text::timestamptz ORDER BY settled_at, seq LIMIT $2::text::int
        ), deleted AS (
          DELETE FROM ${table} o USING old WHERE o.seq = old.seq AND o.state = 'delivered' RETURNING 1
        ), result AS (SELECT count(*) AS count FROM deleted)`,
        [deliveredBefore.toISOString(), String(integer(limit, 'limit', 1, 100_000))],
      );
      return rows[0]?.count ?? 0;
    },
  };
}
