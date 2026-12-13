import { createHash } from 'node:crypto';
import { canonicalDecimal, isRawJson, parseJsonExact, rawJsonNumber } from '@logbird/contracts';
import { type ClickHouseClient, withPlainReads } from './client';
import { projectMaintenance } from './maintenance-tag';
import { type EventRow, normalizeEvent, type StoredEventRow } from './normalize';
import { deleteAndVerify, read } from './queries';
import { resolveTimestamp } from './timestamp';

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  // Raw JSON numbers hash as one canonical spelling of their exact value (`…993` and `…993.0` are the same number).
  // Doubles that round-trip stay plain numbers, so identity of events without such numbers is unchanged.
  if (isRawJson(value)) return rawJsonNumber(canonicalDecimal(value.rawJSON) ?? value.rawJSON);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, sorted(child)]),
    );
  return value;
}
const TO_JSON = Symbol('toJSON');
const isContainer = (value: unknown): value is object => value !== null && typeof value === 'object' && !isRawJson(value);
/** A leaf exactly as `JSON.stringify(sorted(leaf))` writes it; undefined for a function, a symbol or undefined. */
const leafJson = (value: unknown): string | undefined =>
  JSON.stringify(isRawJson(value) ? rawJsonNumber(canonicalDecimal(value.rawJSON) ?? value.rawJSON) : value);
/** The key order `sorted()` ends with: code-unit order, then array-index keys moved first as an object stores them. */
function sortedKeys(value: object) {
  const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return keys.some((key) => key.charCodeAt(0) >= 48 && key.charCodeAt(0) <= 57) ? Object.keys(Object.fromEntries(keys.map((key) => [key, 0]))) : keys;
}
type Frame = { node: object; keys: string[] | null; index: number; wrote: boolean };
/**
 * The text of `JSON.stringify(sorted(value))`, byte for byte, built with an explicit stack: nesting depth costs heap,
 * never call stack, so a deeply nested event hashes instead of overflowing (#199). Both `sorted()` and
 * `JSON.stringify` recurse per level. A circular value throws a TypeError (it overflowed the stack before).
 */
function canonicalJson(root: unknown): string | undefined {
  if (!isContainer(root)) return leafJson(root);
  const out: string[] = [];
  const path = new Set<object>();
  const stack: Frame[] = [];
  const open = (node: object) => {
    if (path.has(node)) throw new TypeError('Event identity cannot hash a circular value');
    path.add(node);
    const keys = Array.isArray(node) ? null : sortedKeys(node);
    out.push(keys ? '{' : '[');
    stack.push({ node, keys, index: 0, wrote: false });
  };
  open(root);
  for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
    const { node, keys } = frame;
    const length = keys ? keys.length : (node as unknown[]).length;
    if (frame.index >= length) {
      out.push(keys ? '}' : ']');
      path.delete(node);
      stack.pop();
      continue;
    }
    const key = keys ? (keys[frame.index] as string) : frame.index;
    frame.index++;
    const child = (node as Record<string | number, unknown>)[key];
    // An own toJSON function is the one thing JSON.stringify would call on sorted() output: the recursive form decides.
    if (key === 'toJSON' && typeof child === 'function') throw TO_JSON;
    const text = isContainer(child) ? '' : (leafJson(child) ?? (keys ? undefined : 'null'));
    if (text === undefined) continue; // JSON.stringify omits such a property; in an array it writes null.
    if (frame.wrote) out.push(',');
    frame.wrote = true;
    if (keys) out.push(JSON.stringify(key), ':');
    if (isContainer(child)) open(child);
    else out.push(text);
  }
  return out.join('');
}
function canonicalText(value: unknown) {
  try {
    return canonicalJson(value);
  } catch (error) {
    if (error !== TO_JSON) throw error;
    return JSON.stringify(sorted(value));
  }
}
const digest = (value: unknown) =>
  createHash('sha256')
    // An undefined text (a bare function, symbol or undefined) fails in update(), as it always has.
    .update(canonicalText(value) as string)
    .digest('hex');
const iso = (value: string) => new Date(value.endsWith('Z') ? value : `${value.replace(' ', 'T')}Z`);
// Frozen normalized fields from 3a1541f. Materialized and future search fields never enter the old digest.
const legacyFields = [
  'project_id',
  'event_id',
  'timestamp',
  'action',
  'environment',
  'outcome',
  'severity',
  'description',
  'actor_type',
  'actor_id',
  'actor_name',
  'actor_email',
  'impersonator_id',
  'impersonator_name',
  'executor_type',
  'executor_id',
  'executor_name',
  'job_id',
  'job_attempt',
  'tenant_id',
  'tenant_name',
  'source',
  'target_types',
  'target_ids',
  'target_names',
  'changes_fields',
  'changes_before',
  'changes_after',
  'operation_id',
  'parent_event_id',
  'request_id',
  'trace_id',
  'ip',
  'user_agent',
  'conformance',
  'schema_version',
  'attributes',
] as const satisfies readonly (keyof EventRow)[];
export function legacyEventFingerprint(row: StoredEventRow) {
  return digest(Object.fromEntries(legacyFields.map((key) => [key, row[key]])));
}
export function canonicalFingerprint(input: unknown, timestamp: string) {
  return `v1:${digest({ input, timestamp })}`;
}

/** v1 hashes parsed input and resolved time, never search columns or admission rules. */
export function eventFingerprint(row: Pick<EventRow, 'payload' | 'timestamp'>) {
  return canonicalFingerprint(parseJsonExact(row.payload), row.timestamp);
}
export function retryFingerprint(input: unknown, projectId: string, receivedAt: Date, eventId: string, expected = 'v1:', eventAt?: Date) {
  if (expected.startsWith('unreadable:')) return null;
  if (expected.startsWith('v1:')) {
    const occurredAt = input && typeof input === 'object' ? (input as Record<string, unknown>).occurredAt : undefined;
    const timestamp = (eventAt ?? resolveTimestamp(occurredAt, receivedAt).timestamp).toISOString();
    // Evidence stored before exact numbers hashed rounded doubles; nothing persisted tells it apart from a fresh
    // event, so it is never matched at double precision (a retry across the upgrade is a duplicate_id_conflict).
    return canonicalFingerprint(input, timestamp);
  }
  // Unversioned claims hashed 3a1541f columns: keep their numeric-id indexing frozen. Those columns came from JSON.parse,
  // so the input is re-read as doubles first: a JSON number never reaches them with digits the old parser dropped.
  let frozen: unknown;
  try {
    frozen = JSON.parse(JSON.stringify(input));
  } catch {
    return null;
  }
  const result = normalizeEvent(frozen, { projectId, receivedAt, legacyColumns: true });
  if (!result.ok) return null;
  result.row.event_id = eventId;
  return legacyEventFingerprint(result.row);
}
export type EventIdentity = { fingerprint: string; legacyFingerprint: string; receivedAt: Date; eventAt: Date };

function identities(rows: EventRow[]) {
  return new Map(
    rows.map((row) => {
      const receivedAt = iso(row.received_at),
        eventAt = iso(row.timestamp);
      const normalized = { ...row, timestamp: eventAt.toISOString() };
      let fingerprint: string;
      try {
        fingerprint = canonicalFingerprint(parseJsonExact(row.payload), eventAt.toISOString());
      } catch {
        fingerprint = `unreadable:${digest({ payload: row.payload, timestamp: eventAt.toISOString() })}`;
      }
      return [row.event_id, { fingerprint, legacyFingerprint: legacyEventFingerprint(normalized), receivedAt, eventAt }];
    }),
  );
}
/** Cold reconciliation reads authoritative raw evidence, even when an MV never populated the index. */
export async function rawEventIdentities(ch: ClickHouseClient, projectId: string, ids: string[]) {
  if (!ids.length) return new Map<string, EventIdentity>();
  return identities(
    await read<EventRow>(
      // Plain reads: identity never depends on a pending mutation (see withPlainReads).
      withPlainReads(ch),
      'SELECT * EXCEPT(category,search_text) FROM events WHERE project_id={project:String} AND event_id IN {ids:Array(String)} ORDER BY received_at,timestamp,event_id LIMIT 1 BY event_id',
      { project: projectId, ids },
    ),
  );
}
/** Fresh misses stay narrow. Payload reads happen only for index hits; dangling pointers fall back per id. */
export async function existingEventIdentities(ch: ClickHouseClient, projectId: string, ids: string[]) {
  if (!ids.length) return new Map<string, EventIdentity>();
  // Plain reads: ingest must not fail while a foreign mutation that cannot be applied on the fly is pending, and a
  // pending Logbird DELETE hides only rows past retention (a retry of one is then a duplicate, as it always was).
  const plain = withPlainReads(ch);
  const hits = await read<{ event_id: string; timestamp: string; received_at: string }>(
    plain,
    'SELECT event_id,timestamp,received_at FROM event_ids WHERE project_id={project:String} AND event_id IN {ids:Array(String)} ORDER BY received_at,timestamp,event_id LIMIT 1 BY event_id',
    { project: projectId, ids },
  );
  if (!hits.length) return new Map<string, EventIdentity>();
  const found = identities(
    await read<EventRow>(
      plain,
      'SELECT * EXCEPT(category,search_text) FROM events WHERE project_id={project:String} AND (timestamp,event_id) IN arrayZip({timestamps:Array(DateTime64(3))},{hitIds:Array(String)}) AND (timestamp,event_id,received_at) IN arrayZip({timestamps:Array(DateTime64(3))},{hitIds:Array(String)},{received:Array(DateTime64(3))}) ORDER BY received_at,timestamp,event_id LIMIT 1 BY event_id',
      {
        project: projectId,
        timestamps: hits.map((hit) => hit.timestamp),
        hitIds: hits.map((hit) => hit.event_id),
        received: hits.map((hit) => hit.received_at),
      },
    ),
  );
  const missing = [...new Set(hits.map((hit) => hit.event_id))].filter((id) => !found.has(id));
  for (const [id, identity] of await rawEventIdentities(ch, projectId, missing)) found.set(id, identity);
  return found;
}
/** Caller holds the exclusive project lock. Keep every surviving raw identity protected. */
export async function repairEventIndex(client: ClickHouseClient, projectId: string, ids: string[], stored: Map<string, EventIdentity>) {
  const ch = projectMaintenance(client, projectId);
  const absent = ids.filter((id) => !stored.has(id));
  if (stored.size)
    await ch.insert({
      table: 'event_ids',
      format: 'JSONEachRow',
      values: [...stored].map(([event_id, identity]) => ({
        project_id: projectId,
        event_id,
        received_at: identity.receivedAt.toISOString(),
        timestamp: identity.eventAt.toISOString(),
      })),
    });
  // A stale pointer only costs a raw-row fallback lookup (existingEventIdentities), so it must not block recovery:
  // valid pointers are written first, and a delete that stays visible (restored parts) is reported, not thrown.
  if (absent.length)
    try {
      await deleteAndVerify(ch, projectId, 'event_ids', 'event_id IN {ids:Array(String)}', { ids: absent }, { logIncomplete: false });
    } catch (error) {
      if ((error as { code?: string })?.code !== 'LOGBIRD_DELETE_INCOMPLETE') throw error;
      console.warn(JSON.stringify({ level: 'warn', event: 'clickhouse.event_index_stale_pointers', projectId, count: absent.length }));
    }
}
