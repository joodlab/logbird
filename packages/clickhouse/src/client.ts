import { Readable } from 'node:stream';
import { type ClickHouseClient, createClient } from '@clickhouse/client';
import type { StoredEventRow } from './normalize';

export type { ClickHouseClient } from '@clickhouse/client';
export function createClickHouseClient(env = process.env): ClickHouseClient {
  return configuredClient(env, INGEST_CLAIM_LEASE_MS);
}
const CLICKHOUSE_MAINTENANCE_TIMEOUT_MS = 15 * 60_000;
const CLICKHOUSE_MAINTENANCE_MAX_EXECUTION_SECONDS = 600;
const MAINTENANCE_MAX_EXECUTION_CEILING_SECONDS = 86_400;
/**
 * Server-side budget for each migration copy and cold-maintenance statement. Large installs can raise it; it can
 * never drop below the default, which every documented upgrade measurement assumes.
 */
export function maintenanceMaxExecutionSeconds(env: NodeJS.ProcessEnv = process.env) {
  const raw = env.CLICKHOUSE_MAINTENANCE_MAX_EXECUTION_SECONDS?.trim();
  if (!raw) return CLICKHOUSE_MAINTENANCE_MAX_EXECUTION_SECONDS;
  const seconds = Number(raw);
  if (!Number.isInteger(seconds) || seconds < CLICKHOUSE_MAINTENANCE_MAX_EXECUTION_SECONDS || seconds > MAINTENANCE_MAX_EXECUTION_CEILING_SECONDS)
    throw new Error(
      `CLICKHOUSE_MAINTENANCE_MAX_EXECUTION_SECONDS must be an integer from ${CLICKHOUSE_MAINTENANCE_MAX_EXECUTION_SECONDS} to ${MAINTENANCE_MAX_EXECUTION_CEILING_SECONDS}`,
    );
  return seconds;
}
/**
 * Progress headers keep the socket alive during long statements, but Node rejects a response whose headers exceed
 * 16 KiB. Each progress header is about 250 bytes; at most ~20 per statement keeps the total near 5 KiB.
 */
export function progressHeaderIntervalMs(maxExecutionSeconds: number) {
  return Math.max(30_000, Math.ceil(maxExecutionSeconds / 20) * 1000);
}
export function createMaintenanceClickHouseClient(env = process.env): ClickHouseClient {
  const maxExecutionSeconds = maintenanceMaxExecutionSeconds(env);
  // The socket-idle timeout must outlast the server budget, with room for the final response.
  const requestTimeout = Math.max(CLICKHOUSE_MAINTENANCE_TIMEOUT_MS, (maxExecutionSeconds + 300) * 1000);
  return configuredClient(env, requestTimeout, maxExecutionSeconds);
}
/**
 * A maintenance client with its own ClickHouse session, so temporary tables live across its statements (the retention
 * run stages rollup rows in one between its two fences). Run one statement at a time on it; close it when done.
 */
export function createSessionClickHouseClient(sessionId: string, env = process.env): ClickHouseClient {
  const maxExecutionSeconds = maintenanceMaxExecutionSeconds(env);
  const requestTimeout = Math.max(CLICKHOUSE_MAINTENANCE_TIMEOUT_MS, (maxExecutionSeconds + 300) * 1000);
  return configuredClient(env, requestTimeout, maxExecutionSeconds, sessionId);
}
function configuredClient(env: NodeJS.ProcessEnv, requestTimeout: number, maxExecutionTime?: number, sessionId?: string): ClickHouseClient {
  return createClient({
    url: env.CLICKHOUSE_URL,
    database: env.CLICKHOUSE_DATABASE,
    username: env.CLICKHOUSE_USER,
    password: env.CLICKHOUSE_PASSWORD,
    // This is a socket-idle timeout for every operation, independent of the INSERT lease.
    request_timeout: requestTimeout,
    ...(sessionId === undefined ? {} : { session_id: sessionId }),
    clickhouse_settings: {
      date_time_input_format: 'best_effort',
      output_format_json_quote_64bit_integers: 0,
      // Every read applies DELETE mutations that are still being materialized: the hourly retention run creates its
      // DELETEs without waiting for them (#268), so no reader may see a row a pending DELETE removes. The few reads
      // that must see stored parts as they are pass 0 explicitly (see CLICKHOUSE_PLAIN_READ).
      apply_mutations_on_fly: 1,
      // A pending mutation whose predicate calls now() or a subquery cannot be applied on the fly: while it is pending,
      // every such read fails. Every mutation Logbird creates resolves them to literals when it is created.
      mutations_execute_nondeterministic_on_initiator: 1,
      mutations_execute_subqueries_on_initiator: 1,
      ...(sessionId === undefined ? {} : { session_timeout: '900' }),
      ...(maxExecutionTime === undefined
        ? {}
        : {
            max_execution_time: maxExecutionTime,
            send_progress_in_http_headers: 1,
            http_headers_progress_interval_ms: String(progressHeaderIntervalMs(maxExecutionTime)),
          }),
    },
  });
}
/** For the reads that must see stored parts as they are, ignoring pending DELETE mutations (retention verification). */
export const CLICKHOUSE_PLAIN_READ = { apply_mutations_on_fly: 0 } as const;
/**
 * The client with every query read plain (CLICKHOUSE_PLAIN_READ). Only ingest's identity lookups use it: a pending
 * Logbird DELETE hides only rows that are already past retention, so seeing them is safe there, and ingest must not
 * fail when a foreign mutation that cannot be applied on the fly is pending (#268, condition 8).
 */
export function withPlainReads(ch: ClickHouseClient): ClickHouseClient {
  return new Proxy(ch, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (property === 'query' && typeof value === 'function')
        return (params: Parameters<ClickHouseClient['query']>[0]) =>
          value.call(target, { ...params, clickhouse_settings: { ...params.clickhouse_settings, ...CLICKHOUSE_PLAIN_READ } });
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
/**
 * A read refused because a pending mutation on the table cannot be applied on the fly (its predicate calls now(),
 * rand() or a subquery, created outside Logbird). Readers answer 503 `store_maintenance_blocking` until it finishes.
 */
export function isPendingMutationBlockingReads(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if (current instanceof Error && /cannot be applied on fly/i.test(current.message)) return true;
    current = current && typeof current === 'object' && 'cause' in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}
/** Seconds a caller should wait before retrying after `store_overloaded`. */
export const STORE_OVERLOADED_RETRY_AFTER_SECONDS = 30;
/**
 * A read ClickHouse refused because the server as a whole is out of memory (#353), whatever the query was. The same
 * query succeeds once the store recovers, so the API answers a retryable 503 `store_overloaded`, never `invalid_query`.
 */
export class StoreOverloadedError extends Error {
  readonly code = 'store_overloaded';
  readonly retryAfter = STORE_OVERLOADED_RETRY_AFTER_SECONDS;
  constructor(options?: { cause?: unknown }) {
    super('The event store is temporarily out of memory. Retry in about 30 seconds.', options);
    this.name = 'StoreOverloadedError';
  }
}
// ClickHouse reports every memory refusal as MEMORY_LIMIT_EXCEEDED (241); only the text says whose limit it was.
// Server-wide: the total limit (26.x "(total) memory limit exceeded", older "Memory limit (total) exceeded"), the
// per-user limit across concurrent queries, and a query the overcommit tracker chose to stop. "Query memory limit
// exceeded" / "Memory limit (for query) exceeded" is this query's own budget and is not matched.
const SERVER_MEMORY_LIMIT =
  /\(total\) memory limit exceeded|memory limit \(total\) exceeded|\buser memory limit exceeded|memory limit \(for user\) exceeded|selected to stop by OvercommitTracker/i;
/**
 * True when ClickHouse failed because the server ran out of memory (total limit, overcommit kill, or the operating
 * system refusing an allocation), as opposed to one query exceeding its own `max_memory_usage`. The error must carry
 * ClickHouse's memory code or type, so query text echoed in another error never matches.
 */
export function isStoreMemoryPressure(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if (current instanceof StoreOverloadedError) return true;
    if (current instanceof Error) {
      const { code, type } = current as { code?: unknown; type?: unknown };
      const text = `${current.message} ${typeof type === 'string' ? type : ''}`;
      if (String(code) === '173' || /\bCANNOT_ALLOCATE_MEMORY\b/.test(text)) return true;
      if ((String(code) === '241' || /\bMEMORY_LIMIT_EXCEEDED\b/.test(text)) && SERVER_MEMORY_LIMIT.test(current.message)) return true;
    }
    current = current && typeof current === 'object' && 'cause' in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}
/** The ClickHouse line Logbird supports (docs/self-hosting.md). Retention relies on apply_mutations_on_fly as measured on it. */
const SUPPORTED_CLICKHOUSE = { major: 26, minor: 9 } as const;
/**
 * Startup check: the connected ClickHouse is the supported line or newer and has `apply_mutations_on_fly`. An older
 * server fails here, with a sentence that names its version, instead of on the first read.
 */
export async function assertSupportedClickHouse(ch: ClickHouseClient) {
  const [row] = await (
    await ch.query({
      query: "SELECT version() version, (SELECT count() FROM system.settings WHERE name = 'apply_mutations_on_fly') onTheFly",
      format: 'JSONEachRow',
    })
  ).json<{ version: string; onTheFly: number }>();
  const [major = 0, minor = 0] = String(row?.version ?? '')
    .split('.')
    .map(Number);
  const supported = major > SUPPORTED_CLICKHOUSE.major || (major === SUPPORTED_CLICKHOUSE.major && minor >= SUPPORTED_CLICKHOUSE.minor);
  if (!supported || Number(row?.onTheFly) !== 1)
    throw new Error(
      `Logbird needs ClickHouse ${SUPPORTED_CLICKHOUSE.major}.${SUPPORTED_CLICKHOUSE.minor} or newer (with apply_mutations_on_fly); the configured server runs ClickHouse ${row?.version ?? 'unknown'}. Upgrade ClickHouse before starting Logbird.`,
    );
  return row?.version ?? '';
}
export const INGEST_CLAIM_LEASE_MS = 60_000;
export const ASYNC_INSERT_FLUSH_BOUND_MS = 10_000;
const INSERT_MAX_EXECUTION_SECONDS = 30;
export const INSERT_LEASE_BUDGET_MS = INSERT_MAX_EXECUTION_SECONDS * 1000 + ASYNC_INSERT_FLUSH_BOUND_MS;
// Query-level pins win over user profiles, so an operator profile cannot reintroduce the synchronous fallback (above
// async_insert_max_data_size) or split a statement into several insert blocks (partial writes on a parse error).
// A 5 MiB request normalizes to at most ~15 MiB for realistic content (changes are duplicated and payload escaped
// twice); 64 MiB covers that with headroom without letting the async queue buffer gigabytes. Only an absurd body
// (e.g. hundreds of attribute paths repeating a huge key prefix) can exceed it: ingest chunks cached rows at this
// limit. A single oversized row still fails safe through insertEvents' byte guard (ambiguous, recovery reconciles).
export const INGEST_ASYNC_MAX_DATA_SIZE = 64 * 1024 * 1024;
// UInt64 settings travel as strings; Float settings use numbers in @clickhouse/client.
export const INGEST_INSERT_SETTINGS = {
  // Never acknowledge a statement that silently skipped malformed rows under an operator profile.
  input_format_allow_errors_num: '0',
  input_format_allow_errors_ratio: 0,
  async_insert_max_data_size: String(INGEST_ASYNC_MAX_DATA_SIZE),
  // ClickHouse 26.9 defaults, pinned explicitly: well above the 1000-row / 64 MiB statement maximum.
  min_insert_block_size_rows: '1048449',
  min_insert_block_size_bytes: '268402944',
  max_insert_block_size: '1048449',
} as const;
const CLICKHOUSE_PARSE_ERROR_CODES = new Set(['6', '25', '27', '38', '41', '53', '69', '72']);
// Authentication/query rejection is definite; resource limits and async-wait timeouts are not.
const CLICKHOUSE_PREWRITE_ERROR_CODES = new Set([...CLICKHOUSE_PARSE_ERROR_CODES, '60', '62', '81', '164', '452', '497', '516']);
export class AmbiguousInsertError extends Error {
  constructor() {
    super('Storage acknowledgement is unresolved after sending the body');
    this.name = 'AmbiguousInsertError';
  }
}
export class InsertLeaseExhaustedError extends Error {
  constructor() {
    super('Insert lease lacks time to finish before expiry');
    this.name = 'InsertLeaseExhaustedError';
  }
}
/**
 * True only for a parse failure ClickHouse reports before writing anything. Pass the statement body when available:
 * a view name inside a quoted excerpt of that body is ClickHouse quoting the offending input, not a failing view.
 */
export function isPrewriteParseError(error: unknown, body?: string) {
  return (
    error instanceof Error &&
    'code' in error &&
    CLICKHOUSE_PARSE_ERROR_CODES.has(String(error.code)) &&
    // Read outside our own input excerpts, so row input can't impersonate the async path either.
    /\bWhile executing WaitForAsyncInsert\b/i.test(withoutBodyExcerpts(error.message, body)) &&
    !isViewFailure(error, body)
  );
}

// Our materialized views all end in _mv; ClickHouse names a failing one db-qualified (the database is configurable).
// Matching names rather than the word "view" keeps quoted row values such as 'page.view' from turning a genuine
// parse failure into an ambiguous one, while unfamiliar wording that names a view still fails safe. The known list
// is checked against every CREATE MATERIALIZED VIEW in this package by client.test.ts.
export const LOGBIRD_MATERIALIZED_VIEWS = [
  'attribute_keys_mv',
  'entities_actor_mv',
  'entities_executor_mv',
  'entities_target_mv',
  'entities_tenant_mv',
  'event_ids_mv',
  'event_ids_v2_mv',
  'event_ids_v3_mv',
  'events_by_minute_mv',
  'events_lateness_mv',
] as const;
// A database qualifier may be backtick-quoted when it needs it (`my-db`.custom_mv).
const QUALIFIED_VIEW_NAME = /(?:\b\w+|`[^`\s]+`)\.`?\w+_mv\b/;
const MATERIALIZED_VIEW_NAME = new RegExp(`${QUALIFIED_VIEW_NAME.source}|\\b(?:${LOGBIRD_MATERIALIZED_VIEWS.join('|')})\\b`, 'i');
const VIEW_PUSH_PHRASE = /(?:^|[(:]\s*|\n\s*)while pushing to (?:materialized )?view\b/i;
// ClickHouse prints the offending input in single quotes after these fixed markers, escaping backslashes, quotes and
// control characters. Only such excerpts are treated as input; a quoted span in any other context (an identifier in
// unfamiliar failure wording, say) stays in the message. Bounded so a hostile message costs at most a few body scans.
const INPUT_EXCERPT = /(before:\s*|Cannot parse (?:value|string)\s+|parsed text:\s*)'((?:[^'\\]|\\.){0,1024})'/gi;
const MAX_INPUT_EXCERPTS = 8;
const CONTROL_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t' };
const unescapeQuoted = (text: string) => text.replace(/\\(.)/g, (_, c: string) => CONTROL_ESCAPES[c] ?? c);
/** The message without input excerpts that provably come from our own body. */
function withoutBodyExcerpts(message: string, body?: string) {
  if (body === undefined) return message;
  let excerpts = 0;
  return message.replace(INPUT_EXCERPT, (span, marker: string, quoted: string) => {
    // ClickHouse cuts an excerpt at a byte limit; a cut inside a UTF-8 character decodes as a trailing U+FFFD.
    const text = quoted.replace(/�$/, '');
    return ++excerpts <= MAX_INPUT_EXCERPTS && (body.includes(text) || body.includes(unescapeQuoted(text))) ? `${marker}''` : span;
  });
}
function isViewFailure(error: unknown, body?: string) {
  if (!(error instanceof Error)) return false;
  // Both view markers are checked outside body excerpts, so row input can neither hide nor impersonate them.
  const context = withoutBodyExcerpts(error.message, body);
  return (
    VIEW_PUSH_PHRASE.test(context) ||
    ('code' in error && String(error.code) === '60' && /^Target table .+ of view .+ (?:doesn't|does not) exists?\b/i.test(error.message)) ||
    MATERIALIZED_VIEW_NAME.test(context)
  );
}
export async function insertEvents(
  ch: ClickHouseClient,
  rows: StoredEventRow[],
  leaseExpiresAt = Date.now() + INGEST_CLAIM_LEASE_MS,
  serializedBody?: string,
) {
  if (!rows.length) return;
  let bodySent = false;
  let bodyBytes = 0;
  let sentBody: string | undefined;
  // A single byte body avoids the client's per-row object transform/backpressure pipeline.
  // Keep serialization and the lease check lazy: socket acquisition can be delayed.
  const values = new Readable({
    read() {
      try {
        const body = serializedBody ?? `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
        bodyBytes = Buffer.byteLength(body);
        sentBody = body;
        if (Date.now() + INSERT_LEASE_BUDGET_MS > leaseExpiresAt) throw new InsertLeaseExhaustedError();
        bodySent = true;
        this.push(body);
        this.push(null);
      } catch (error) {
        this.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    },
  });
  try {
    if (Date.now() >= leaseExpiresAt) throw new InsertLeaseExhaustedError();
    const result = await ch.exec({
      query: 'INSERT INTO events FORMAT JSONEachRow',
      values,
      abort_signal: AbortSignal.timeout(Math.max(1, leaseExpiresAt - Date.now())),
      clickhouse_settings: {
        ...INGEST_INSERT_SETTINGS,
        async_insert: 1,
        wait_for_async_insert: 1,
        max_execution_time: INSERT_MAX_EXECUTION_SECONDS,
        async_insert_busy_timeout_max_ms: 1000,
        wait_for_async_insert_timeout: 40,
      },
    });
    // exec owns a response stream; acknowledgement is complete only after consuming it.
    for await (const _chunk of result.stream) {
      /* INSERT has no result rows. */
    }
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    // The same parse code can originate inside a failing MV after the source row was written.
    const definite = CLICKHOUSE_PARSE_ERROR_CODES.has(code)
      ? bodyBytes <= INGEST_ASYNC_MAX_DATA_SIZE && isPrewriteParseError(error, sentBody)
      : CLICKHOUSE_PREWRITE_ERROR_CODES.has(code) && !isViewFailure(error, sentBody);
    if (bodySent && !definite) throw new AmbiguousInsertError();
    throw error;
  } finally {
    values.destroy();
  }
}

const restricted = new WeakSet<ClickHouseClient>();
/**
 * Credentials embedded in CLICKHOUSE_URL take precedence over the username/password options in the driver and would
 * silently authenticate as the main account: restricted clients connect with the URL's userinfo removed. An unset URL
 * stays unset (the driver's default applies); everything else in the URL is kept as written.
 */
export function withoutUrlCredentials(value: string | undefined) {
  if (!value) return value;
  const url = new URL(value);
  if (!url.username && !url.password) return value;
  url.username = '';
  url.password = '';
  return url.toString();
}
export function createQueryClickHouseClient(env = process.env): ClickHouseClient | null {
  if (!env.CLICKHOUSE_QUERY_USER || !env.CLICKHOUSE_QUERY_PASSWORD) return null;
  const client = createClickHouseClient({
    ...env,
    CLICKHOUSE_URL: withoutUrlCredentials(env.CLICKHOUSE_URL),
    CLICKHOUSE_USER: env.CLICKHOUSE_QUERY_USER,
    CLICKHOUSE_PASSWORD: env.CLICKHOUSE_QUERY_PASSWORD,
  });
  restricted.add(client);
  return client;
}
export function isQueryClient(ch: ClickHouseClient) {
  return restricted.has(ch);
}
const boundTenants = new WeakMap<ClickHouseClient, string>();
/**
 * The restricted query client bound to one tenant (#138 phase 2). Every query through it sends that tenant to the row
 * policy, whatever the SQL or its parameters say, so a query that forgot the scope predicate still sees only the tenant.
 */
export function withTenant(ch: ClickHouseClient, tenantId: string): ClickHouseClient {
  if (!restricted.has(ch)) throw new Error('Only the restricted query client can be bound to a tenant');
  if (boundTenants.has(ch)) throw new Error('This client is already bound to a tenant');
  if (!tenantId) throw new Error('A tenant binding needs a tenant');
  // An explicit read handle, not a view of the client: it exposes only `query` (what read() uses), always with the
  // tenant setting (a different tenant is refused). Nothing else reaches the shared client — no ping, exec, command,
  // insert, streaming of unbound queries, close or disposal of the shared pool, and no way back to the client itself.
  const query = (params: Parameters<ClickHouseClient['query']>[0]) => {
    const settings = (params.clickhouse_settings ?? {}) as Record<string, unknown>;
    if (settings.SQL_logbird_tenant !== undefined && settings.SQL_logbird_tenant !== tenantId)
      throw new Error('Scope tenant does not match the bound tenant');
    return ch.query({ ...params, clickhouse_settings: { ...params.clickhouse_settings, SQL_logbird_tenant: tenantId } });
  };
  const bound = Object.freeze(Object.assign(Object.create(null), { query })) as unknown as ClickHouseClient;
  restricted.add(bound);
  boundTenants.set(bound, tenantId);
  return bound;
}
/** The tenant a restricted client is bound to, if any. */
export const boundTenant = (ch: ClickHouseClient) => boundTenants.get(ch);
