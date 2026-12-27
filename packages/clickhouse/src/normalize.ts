import { randomBytes } from 'node:crypto';
import {
  CHANGE_COMMIT_STATES,
  type ChangeCommitState,
  type ChangeValueKind,
  canonicalDecimal,
  EVENT_LIMITS,
  EXACT_NUMBER_MAX_DEPTH,
  hasDeepRawNumbers,
  isRawJson,
  mayHoldInexactNumbers,
  parseJsonExact,
  plainDecimal,
  rawJsonText,
  TRUNCATED_ATTRIBUTE_PREFIX,
  TRUNCATED_ATTRIBUTES,
} from '@logbird/contracts';
import { resolveTimestamp } from './timestamp';

function uuidv7() {
  const b = randomBytes(16);
  b.writeUIntBE(Date.now(), 0, 6);
  b[6] = ((b[6] ?? 0) & 15) | 112;
  b[8] = ((b[8] ?? 0) & 63) | 128;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// A raw JSON number (parseJsonExact keeps digits a double cannot hold) is a leaf value, never an object.
const object = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && !isRawJson(v) ? (v as Record<string, unknown>) : {};
const isHigh = (code: number) => code >= 0xd8_00 && code <= 0xdb_ff;
const isLow = (code: number) => code >= 0xdc_00 && code <= 0xdf_ff;
// A valid pair straddling a cap must not become a native JSONEachRow parse rejection.
const capText = (s: string, cap: number) => s.slice(0, isHigh(s.charCodeAt(cap - 1)) && isLow(s.charCodeAt(cap)) ? cap - 1 : cap);
// Search columns are lossy by design: a lone surrogate (which ClickHouse rejects as invalid UTF-8, code 25) becomes
// U+FFFD, like String.prototype.toWellFormed. The raw payload and v1 identity keep the original input.
const wellFormed = (s: string) => s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
// Numbers (ids from integer keys, numeric names) are indexed by their exact decimal text, like a string would be.
// Legacy (pre-v1) receipt fingerprints froze the old columns, where a number indexed as ''.
const textOf = (v: unknown, cap: number, numbers: boolean): string => {
  // A numeric id is stored as the plain decimal text of its exact value (42, 42.0 and 4.2e1 are all "42"); when that
  // pads too much or does not fit the column, as its canonical scientific spelling (1e256), which is unique per value.
  // A number whose digits do not fit is not indexed: truncating could merge distinct ids.
  if (typeof v !== 'string') return (numbers ? numericId(v, textNumberMax(cap)) : null) ?? '';
  return capText(wellFormed(v.trim()), cap);
};
// A plain decimal adds at most this many zeros to the significant digits, so a compact spelling such
// as 1e+2047 never expands to kilobytes per row; past it the value keeps its unique scientific spelling.
const PLAIN_PADDING = 32;
// Indexed numbers are shorter than the shortest text a longer string can be truncated to, so a truncated string can
// never equal one. A code-unit cap keeps at least `cap - 1` units (one less when a surrogate pair straddles it); the
// 2 KB attribute cut keeps at least 2,045 bytes (a split UTF-8 sequence is dropped, up to 3 bytes).
const textNumberMax = (cap: number) => cap - 2;
const ATTRIBUTE_BYTES = EVENT_LIMITS.attributeBytes;
const ATTRIBUTE_NUMBER_MAX = ATTRIBUTE_BYTES - 4;
/** The index text of a number: plain decimal, else unique scientific, else null; never longer than `maxLength`. */
function numericId(v: unknown, maxLength: number): string | null {
  const plain = plainDecimal(v, maxLength, PLAIN_PADDING);
  if (plain !== null) return plain;
  const text = rawJsonText(v);
  const scientific = text === null ? null : canonicalDecimal(text);
  return scientific !== null && scientific.length <= maxLength ? scientific : null;
}
const value = (v: unknown): string => (typeof v === 'string' ? v : (JSON.stringify(v) ?? ''));

// An unusable supplied value still reserves its unit; only a missing field can be filled.
const enrichmentText = (v: unknown, cap: number) => (typeof v === 'string' ? capText(wellFormed(v), cap) : v === undefined ? undefined : '');

function senderEnrichment(context: Record<string, unknown>) {
  if (context.client === undefined && context.geo === undefined) return;
  const client = object(context.client);
  const browser = object(client.browser);
  const os = object(client.os);
  const geo = object(context.geo);
  return {
    client_browser: enrichmentText(browser.name, 128),
    client_browser_version: enrichmentText(browser.version, 64),
    client_os: enrichmentText(os.name, 128),
    client_os_version: enrichmentText(os.version, 64),
    client_device: enrichmentText(client.device, 64),
    geo_country: geo.country === undefined ? undefined : typeof geo.country === 'string' && /^[A-Z]{2}$/.test(geo.country) ? geo.country : '',
    geo_region: enrichmentText(geo.region, 128),
    geo_city: enrichmentText(geo.city, 128),
  };
}
// Non-string values already have JSON text here, including exact numbers represented internally by JSON.rawJSON.
function indexedChangeKind(input: unknown, text: string): ChangeValueKind | undefined {
  if (typeof input === 'string') return 'string';
  switch (text[0]) {
    case undefined:
      return 'absent';
    case 'n':
      return 'null';
    case '"':
      // An in-process value with toJSON serialized to a string including its quotes.
      return;
    case 't':
    case 'f':
      return 'boolean';
    case '{':
    case '[':
      return 'json';
    default:
      return 'number';
  }
}
function wireChangeKind(input: unknown): ChangeValueKind {
  if (input === null) return 'null';
  const kind = typeof input;
  if (kind === 'object') return isRawJson(input) ? 'number' : 'json';
  if (kind === 'string' || kind === 'number' || kind === 'boolean') return kind;
  return 'absent';
}
function verifiedChangeKinds(
  wireChanges: unknown[],
  indexedFields: unknown[],
  indexedKinds: (ChangeValueKind | undefined)[],
  side: 'before' | 'after',
): ChangeValueKind[] {
  if (Math.min(wireChanges.length, 256) !== indexedFields.length) return [];
  const kinds: ChangeValueKind[] = [];
  for (const [index, field] of indexedFields.entries()) {
    const change = object(wireChanges[index]);
    const kind = wireChangeKind(change[side]);
    if (change.field !== field || kind !== indexedKinds[index]) return [];
    kinds.push(kind);
  }
  return kinds;
}
const isNumber = (v: unknown) => typeof v === 'number' || isRawJson(v);
/** An id kept whole or not at all ('' then): cutting or repairing it could turn it into another record's id. */
function wholeText(v: unknown, cap: number): string {
  const text = textOf(v, cap, true);
  return typeof v === 'string' && text !== v.trim() ? '' : text;
}
/**
 * The record and commit evidence stated on each indexed change, one entry per change in every array, or empty arrays when
 * no change states any. Only what the producer wrote on that change counts: nothing here reads targets or outcome.
 * `unusable` is how many changes stated something that could not be kept.
 */
function changeAttribution(wireChanges: unknown[], indexedFields: unknown[]) {
  const columns = {
    changes_record_type: [] as string[],
    changes_record_id: [] as string[],
    changes_record_version: [] as string[],
    changes_commit_state: [] as ('unstated' | ChangeCommitState)[],
    changes_commit_id: [] as string[],
  };
  let stated = false;
  let unusable = 0;
  // An in-process toJSON hook can make the stored payload disagree with the indexed changes: claim nothing for them then.
  const aligned = Math.min(wireChanges.length, EVENT_LIMITS.changes) === indexedFields.length;
  for (const [index, field] of indexedFields.entries()) {
    const change = object(wireChanges[index]);
    const own = aligned && change.field === field ? change : {};
    let dropped = false;
    const keep = (v: unknown) => {
      const text = wholeText(v, EVENT_LIMITS.changeReference);
      if (!text && v !== undefined && v !== null) dropped = true;
      return text;
    };
    const record = object(own.record);
    let type = typeof record.type === 'string' ? wholeText(record.type, EVENT_LIMITS.changeRecordType) : '';
    let id = wholeText(record.id, EVENT_LIMITS.changeReference);
    let version = '';
    if (type && id) version = keep(record.version);
    else {
      // Half a record names none.
      type = '';
      id = '';
      if (own.record !== undefined && own.record !== null) dropped = true;
    }
    const commit = object(own.commit);
    const state = CHANGE_COMMIT_STATES.find((known) => known === commit.state);
    const commitId = state ? keep(commit.id) : '';
    if (!state && own.commit !== undefined && own.commit !== null) dropped = true;
    columns.changes_record_type.push(type);
    columns.changes_record_id.push(id);
    columns.changes_record_version.push(version);
    columns.changes_commit_state.push(state ?? 'unstated');
    columns.changes_commit_id.push(commitId);
    if (id || state) stated = true;
    if (dropped) unusable++;
  }
  if (!stated) for (const column of Object.values(columns)) column.length = 0;
  return { columns, unusable };
}
// executor.attempt truncated toward zero from the exact decimal (1.99999999999999999 is 1, not 2), clamped to UInt16
// as JSON.parse gave (1e400 is 65535, negatives 0). Legacy (pre-v1) columns keep the double conversion.
function attemptOf(v: unknown, legacy: boolean): number {
  if (!isNumber(v)) return 0;
  if (legacy || !isRawJson(v)) return Math.min(65_535, Math.max(0, Math.trunc(Number(isRawJson(v) ? v.rawJSON : v)) || 0));
  const canonical = canonicalDecimal(v.rawJSON);
  if (canonical === null || canonical === '0' || canonical.startsWith('-')) return 0;
  const e = canonical.indexOf('e');
  const digits = canonical.slice(0, e);
  const integer = digits.length + Number(canonical.slice(e + 1));
  if (integer <= 0) return 0;
  if (integer > 5) return 65_535;
  return Math.min(65_535, Number(digits.slice(0, integer).padEnd(integer, '0')));
}
// Characters a JSON number is spelled with: a composite value cut inside one must not keep its partial digits.
const numberChar = (c: string | undefined) => c !== undefined && /[\d.eE+-]/.test(c);
/** True when the JSON text `json` ends inside a string literal (one linear scan honouring escapes). */
function endsInsideString(json: string): boolean {
  let inside = false;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (inside && c === '\\') i++;
    else if (c === '"') inside = !inside;
  }
  return inside;
}
/** A cut at ingest: what the warning says (counts only, never event data) and the reserved attribute it sets. */
type IngestCut =
  | { code: 'targets_truncated' | 'changes_truncated'; reason: string; sent: number; indexed: number; limit: number }
  | { code: 'change_fields_truncated'; reason: string; cut: number; limit: number };
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
function truncations(wire: Record<string, unknown>, indexedTargets: number, indexedChanges: number, fields: unknown[]) {
  const cuts: (IngestCut & { attribute: string })[] = [];
  const sentTargets = Array.isArray(wire.targets) ? wire.targets.length : 0;
  if (indexedTargets < sentTargets)
    cuts.push({
      code: 'targets_truncated',
      attribute: TRUNCATED_ATTRIBUTES.targets,
      sent: sentTargets,
      indexed: indexedTargets,
      limit: EVENT_LIMITS.targets,
      reason: `${plural(sentTargets, 'target', 'targets')} sent, ${indexedTargets} indexed (at most ${EVENT_LIMITS.targets} per event, in the order sent; a numeric id too long to index is left out). Only the first ${EVENT_LIMITS.targets} entries feed the target index; later entries add nothing to it. The stored payload keeps them all.`,
    });
  const sentChanges = Array.isArray(wire.changes) ? wire.changes.length : 0;
  if (indexedChanges < sentChanges)
    cuts.push({
      code: 'changes_truncated',
      attribute: TRUNCATED_ATTRIBUTES.changes,
      sent: sentChanges,
      indexed: indexedChanges,
      limit: EVENT_LIMITS.changes,
      reason: `${plural(sentChanges, 'change', 'changes')} sent, the first ${indexedChanges} indexed (at most ${EVENT_LIMITS.changes} per event); later entries add nothing to the index. The stored payload keeps them all.`,
    });
  // The same test as the column cap: a field longer than the cap after trimming is cut (see textOf).
  const cut = fields.filter((field) => typeof field === 'string' && wellFormed(field.trim()).length > EVENT_LIMITS.changeField).length;
  if (cut)
    cuts.push({
      code: 'change_fields_truncated',
      attribute: TRUNCATED_ATTRIBUTES.changeFields,
      cut,
      limit: EVENT_LIMITS.changeField,
      reason: `${plural(cut, 'change field name', 'change field names')} longer than ${EVENT_LIMITS.changeField} UTF-16 code units, cut to at most ${EVENT_LIMITS.changeField} in the index. The stored payload keeps ${cut === 1 ? 'the whole name' : 'the whole names'}.`,
    });
  return cuts;
}
export const DEEP_NUMBERS_REASON = `invalid_event: numbers nested deeper than ${EXACT_NUMBER_MAX_DEPTH.toLocaleString('en-US')} levels cannot be stored exactly`;
export function normalizeEvent(input: unknown, ctx: { projectId: string; receivedAt: Date; sdk?: string; legacyColumns?: boolean }) {
  // Only identifiers index numbers (integer primary keys); other text columns keep string-only semantics.
  const text = (v: unknown, cap = 512) => textOf(v, cap, false);
  const idText = (v: unknown, cap = 256) => textOf(v, cap, !ctx.legacyColumns);
  // A numeric id (even 0) is present; legacy columns keep the old truthiness score.
  const present = (v: unknown) => (!ctx.legacyColumns && isNumber(v)) || Boolean(v);
  // Search normalization is intentionally lossy. Identity v1 hashes canonical raw input, NOT these columns.
  // Changing caps/flattening must not change v1 or remove the legacy receipt compatibility path.
  const e = object(input);
  if (typeof e.action !== 'string') return { ok: false as const, reason: 'action must be a string' };
  if (typeof e.id === 'string' && (e.id.includes('\u0000') || /[\uD800-\uDFFF]/u.test(e.id) || e.id.trim().length > 256))
    return { ok: false as const, reason: 'invalid_event_id: id must be valid Unicode, at most 256 UTF-16 code units, and contain no NUL' };
  // Exactness is bounded by depth (stringifying raw values deeper would overflow the stack). An event that holds a
  // number a double cannot keep that deep is rejected on its own, never rounded: a rounded payload would let a changed
  // digit match as an exact retry.
  // The tree walk only runs when the serialized event could hold such a number (or serializing it overflowed), so
  // ordinary events pay one regex scan of their payload, not a second traversal.
  let payload: string;
  try {
    payload = JSON.stringify(input);
  } catch {
    if (hasDeepRawNumbers(input)) return { ok: false as const, reason: DEEP_NUMBERS_REASON };
    return { ok: false as const, reason: 'event must be JSON serializable' };
  }
  if (mayHoldInexactNumbers(payload) && hasDeepRawNumbers(input)) return { ok: false as const, reason: DEEP_NUMBERS_REASON };
  if (Buffer.byteLength(payload) > EVENT_LIMITS.payloadBytes) return { ok: false as const, reason: 'event exceeds 256 KB' };
  const attributes: Record<string, string> = Object.create(null);
  let invalidAttributeKey = false;
  const flatten = (v: unknown, path: string, depth: number) => {
    if (Object.keys(attributes).length >= EVENT_LIMITS.attributes) return;
    // Reject instead of repairing keys: replacement could merge distinct attribute paths.
    if (/[\uD800-\uDFFF]/u.test(path)) {
      invalidAttributeKey = true;
      return;
    }
    const entries = Object.entries(object(v));
    if (entries.length && depth < EVENT_LIMITS.attributeDepth)
      for (const [key, child] of entries) flatten(child, path ? `${path}.${key}` : key, depth + 1);
    else if (!ctx.legacyColumns && (isRawJson(v) || (typeof v === 'number' && Number.isFinite(v)))) {
      // A number is indexed whole, as the plain decimal of its value (0.0000001, not 1e-7) or else its unique scientific
      // spelling, or not at all: a 2 KB prefix of its digits would match a different number. Legacy (pre-v1) columns
      // keep JSON.stringify spelling.
      const exact = numericId(v, ATTRIBUTE_NUMBER_MAX);
      if (exact !== null) attributes[path] = exact;
    } else {
      const bytes = Buffer.from(value(v));
      let cut = bytes
        .subarray(0, ATTRIBUTE_BYTES)
        .toString('utf8')
        .replace(/\uFFFD$/, '');
      // A composite value (JSON text) cut inside a number drops that number's partial digits: a prefix of its digits
      // would match a different number. Only outside string literals: digits inside a string (or a plain string value)
      // are text and keep the plain cut. One linear scan; legacy columns keep the plain cut.
      if (
        !ctx.legacyColumns &&
        typeof v !== 'string' &&
        bytes.length > ATTRIBUTE_BYTES &&
        numberChar(String.fromCharCode(bytes[ATTRIBUTE_BYTES] ?? 0)) &&
        !endsInsideString(cut)
      ) {
        let end = cut.length;
        while (end > 0 && numberChar(cut[end - 1])) end--;
        cut = cut.slice(0, end);
      }
      attributes[path] = cut;
    }
  };
  const known: Record<string, string[]> = {
    actor: ['type', 'id', 'name', 'email'],
    impersonator: ['id', 'name'],
    executor: ['type', 'id', 'name', 'jobId', 'attempt'],
    tenant: ['id', 'name'],
    context: ['operationId', 'parentEventId', 'requestId', 'traceId', 'ip', 'userAgent'],
  };
  const top = [
    'id',
    'action',
    'occurredAt',
    'environment',
    'outcome',
    'severity',
    'description',
    'source',
    'targets',
    'changes',
    'schemaVersion',
    ...Object.keys(known),
  ];
  for (const [key, v] of Object.entries(e)) if (!top.includes(key)) flatten(v, key, 1);
  for (const [key, fields] of Object.entries(known))
    for (const [k, v] of Object.entries(object(e[key]))) if (!fields.includes(k)) flatten(v, `${key}.${k}`, 2);
  const targets = Array.isArray(e.targets) ? e.targets.slice(0, EVENT_LIMITS.targets).map(object) : [];
  // A numeric target id too long to index is left out of the record columns (the payload keeps it): an empty id would
  // make every such target one shared `type:` record.
  const recordTargets = ctx.legacyColumns ? targets : targets.filter((t) => !(isNumber(t.id) && idText(t.id) === ''));
  // Extra target fields are numbered by the target's position in the record columns, so `targets.N.*` always describes
  // targets[N] of the normalized event. A left-out target's extra fields stay in the payload only.
  recordTargets.forEach((t, i) => {
    for (const [k, v] of Object.entries(t)) if (!['type', 'id', 'name'].includes(k)) flatten(v, `targets.${i}.${k}`, 3);
  });
  if (invalidAttributeKey) return { ok: false as const, reason: 'invalid_event: Attribute keys must be valid Unicode' };
  const changes = Array.isArray(e.changes) ? e.changes.slice(0, EVENT_LIMITS.changes).map(object) : [];
  // In-process callers may supply keyed toJSON hooks. Check the payload snapshot, which ingest also uses for identity,
  // before labeling the existing text. An untrustworthy side keeps an empty kind array, like a legacy write.
  const payloadInput = changes.length ? parseJsonExact(payload) : undefined;
  const payloadChanges = object(payloadInput).changes;
  const wireChanges = Array.isArray(payloadChanges) ? payloadChanges : [];
  const indexedFields: unknown[] = [];
  const beforeKinds: (ChangeValueKind | undefined)[] = [];
  const afterKinds: (ChangeValueKind | undefined)[] = [];
  const indexSide = (side: 'before' | 'after', kinds: (ChangeValueKind | undefined)[]) =>
    changes.map((change, i) => {
      const input = change[side];
      const storedText = wellFormed(value(input));
      kinds[i] = indexedChangeKind(input, storedText);
      return storedText;
    });
  const actor = object(e.actor),
    executor = object(e.executor),
    tenant = object(e.tenant),
    context = object(e.context),
    imp = object(e.impersonator);
  // Only `action` is required: a bad occurredAt never drops the event. It is stored at receive time, the original value
  // is kept in attributes['logbird.occurredAt.rejected'] (and in payload), and the caller gets a warning.
  const { timestamp: date, problem: occurredAtProblem, valid: occurredAtValid } = resolveTimestamp(e.occurredAt, ctx.receivedAt);
  if (occurredAtProblem) {
    // A rejected numeric timestamp is indexed whole like any number (two long values never share a prefix match).
    // Same column cap as a rejected string, so a truncated long string never equals an indexed number.
    const rejected =
      isNumber(e.occurredAt) && !ctx.legacyColumns ? numericId(e.occurredAt, textNumberMax(256)) : capText(wellFormed(value(e.occurredAt)), 256);
    // Always replace a caller-supplied value of this reserved key, even when the number cannot be indexed.
    if (rejected !== null) attributes['logbird.occurredAt.rejected'] = rejected;
    else delete attributes['logbird.occurredAt.rejected'];
  } else if (!ctx.legacyColumns) delete attributes['logbird.occurredAt.rejected']; // reserved: only Logbird sets it
  // Cuts of targets, changes and change field names: the event is kept whole in payload; the indexed columns hold
  // the first ones. Each cut is recorded on the event (reserved attributes, counts only) and returned as a warning.
  // Legacy columns are frozen as the pre-v1 normalizer wrote them, which recorded no cuts.
  // A numeric id is not a stable id (spec): it gets a fresh one and a warning, unlike numeric entity ids.
  const id = (typeof e.id === 'string' ? text(e.id, 256) : '') || uuidv7();
  const envelope = {
    project_id: ctx.projectId,
    event_id: id,
    timestamp: date.toISOString(),
    received_at: ctx.receivedAt.toISOString(),
    action: text(e.action, 200),
    environment: text(e.environment, 64) || 'production',
    outcome: text(e.outcome, 32) || 'success',
    severity: text(e.severity, 32) || 'info',
    description: text(e.description, EVENT_LIMITS.description),
    actor_type: text(actor.type, 64),
    actor_id: idText(actor.id),
    actor_name: text(actor.name),
    actor_email: text(actor.email),
    impersonator_id: idText(imp.id),
    impersonator_name: text(imp.name),
    executor_type: text(executor.type, 64),
    executor_id: idText(executor.id),
    executor_name: text(executor.name),
    job_id: idText(executor.jobId),
    job_attempt: attemptOf(executor.attempt, ctx.legacyColumns === true),
    tenant_id: idText(tenant.id),
    tenant_name: text(tenant.name),
    source: text(e.source, 128),
    target_types: recordTargets.map((t) => text(t.type, 64)),
    target_ids: recordTargets.map((t) => idText(t.id)),
    target_names: recordTargets.map((t) => text(t.name)),
    // Preserve the old indexing order for in-process getters and toJSON hooks.
    changes_fields: changes.map((change, i) => {
      const { field } = change;
      indexedFields[i] = field;
      return text(field, EVENT_LIMITS.changeField);
    }),
    changes_before: indexSide('before', beforeKinds),
    changes_after: indexSide('after', afterKinds),
    changes_before_kind: verifiedChangeKinds(wireChanges, indexedFields, beforeKinds, 'before'),
    changes_after_kind: verifiedChangeKinds(wireChanges, indexedFields, afterKinds, 'after'),
    operation_id: idText(context.operationId),
    parent_event_id: idText(context.parentEventId),
    request_id: idText(context.requestId),
    trace_id: idText(context.traceId),
    ip: text(context.ip, 64),
    user_agent: text(context.userAgent, 1024),
    ...senderEnrichment(context),
    attributes,
    payload,
    conformance: Math.round(
      ([
        occurredAtValid,
        present(actor.id),
        actor.type,
        e.outcome,
        targets.length,
        present(tenant.id),
        executor.type,
        present(context.operationId) || present(context.requestId),
        e.description,
      ].filter(Boolean).length /
        9) *
        100,
    ),
    schema_version: idText(e.schemaVersion, 32),
    sdk: text(ctx.sdk, 128),
  };
  const attribution = changeAttribution(ctx.legacyColumns ? [] : wireChanges, ctx.legacyColumns ? [] : indexedFields);
  const row = { ...envelope, ...attribution.columns };
  const warning =
    [
      occurredAtProblem ? `${occurredAtProblem}; stored at receive time` : null,
      isNumber(e.id) ? 'Numeric id is not a stable event id; send a string id for safe retries.' : null,
      attribution.unusable
        ? `${plural(attribution.unusable, 'change states', 'changes state')} a record or commit that cannot be used, which was left out. A record needs a type of at most ${EVENT_LIMITS.changeRecordType} characters and an id, a commit needs the state ${CHANGE_COMMIT_STATES.join(', ')}, and ids and versions hold at most ${EVENT_LIMITS.changeReference} characters. The stored payload keeps what was sent.`
        : null,
    ]
      .filter(Boolean)
      .join('; ') || null;
  // Computed after the row, from the field names it read: each change's field is read once, in the old order.
  // How many were sent is read from the stored payload (the document kept), never from the live input again: an
  // in-process hook (toJSON, a getter) could change the input after the payload was serialized.
  const wire = ctx.legacyColumns
    ? {}
    : object(payloadInput ?? (payload.includes('"targets"') || payload.includes('"changes"') ? parseJsonExact(payload) : undefined));
  const cuts = ctx.legacyColumns ? [] : truncations(wire, recordTargets.length, changes.length, indexedFields);
  if (!ctx.legacyColumns) {
    // Reserved: only Logbird writes under logbird.truncated, so a producer can neither forge a cut nor hide one.
    for (const key of Object.keys(attributes))
      if (key === TRUNCATED_ATTRIBUTE_PREFIX || key.startsWith(`${TRUNCATED_ATTRIBUTE_PREFIX}.`)) delete attributes[key];
    for (const cut of cuts) attributes[cut.attribute] = String(cut.code === 'change_fields_truncated' ? cut.cut : cut.sent);
  }
  return { ok: true as const, row, id, warning, payloadInput, cuts: cuts.map(({ attribute: _attribute, ...cut }) => cut) };
}
export type EventRow = Extract<ReturnType<typeof normalizeEvent>, { ok: true }>['row'];
type AddedColumns =
  | 'changes_before_kind'
  | 'changes_after_kind'
  | keyof ReturnType<typeof changeAttribution>['columns']
  | keyof NonNullable<ReturnType<typeof senderEnrichment>>;
/** Legacy JSONEachRow writers and stored fixtures can omit columns added after the initial schema. */
export type StoredEventRow = Omit<EventRow, AddedColumns> & Partial<Pick<EventRow, AddedColumns>>;
