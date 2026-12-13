import type { IngestRejectionCode } from './index';
import type { LogbirdIngestWarning } from './party-warnings';

const rejectionCodes: ReadonlySet<string> = new Set([
  'invalid_event',
  'invalid_event_id',
  'duplicate_id_conflict',
  'stored_event_unreadable',
  'unverified_after_parse_failure',
] satisfies IngestRejectionCode[]);

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function acknowledge(value: unknown, wireIds: readonly string[], partial: boolean) {
  const error = object(object(value).error);
  if (partial && error.code !== 'ingest_pending' && error.code !== 'ingest_unavailable') return;
  const { accepted, ids, rejected, warnings, indices, eventIds } = object(partial ? error.details : value);
  const validIds = Array.isArray(ids) && accepted === ids.length && ids.length <= wireIds.length;
  const rejections = new Map<number, IngestRejectionCode | undefined>();
  if (Array.isArray(rejected)) {
    for (const entry of rejected) {
      const { index, reason, code } = object(entry);
      if (
        typeof index !== 'number' ||
        !Number.isInteger(index) ||
        wireIds[index] === undefined ||
        typeof reason !== 'string' ||
        rejections.has(index)
      )
        continue;
      rejections.set(index, typeof code === 'string' && rejectionCodes.has(code) ? (code as IngestRejectionCode) : undefined);
    }
  }
  const incomplete = { rejected: rejections, delivered: undefined, warnings: undefined };
  if (
    !validIds ||
    !Array.isArray(rejected) ||
    rejected.length !== rejections.size ||
    ((partial || warnings !== undefined) && !Array.isArray(warnings))
  )
    return incomplete;
  const unresolved = new Set<number>();
  const credit = new Map<string, number>();
  if (partial) {
    if (!Array.isArray(indices) || !Array.isArray(eventIds) || indices.length !== eventIds.length || indices.length > wireIds.length)
      return incomplete;
    for (const [position, index] of indices.entries()) {
      if (
        !Number.isInteger(index) ||
        wireIds[index] === undefined ||
        wireIds[index] !== eventIds[position] ||
        unresolved.has(index) ||
        rejections.has(index)
      )
        return incomplete;
      unresolved.add(index);
    }
  }
  // A 503 must say which positions remain. Without them, its ID list is ambiguous.
  if (partial && ids.length + rejections.size + unresolved.size !== wireIds.length) return incomplete;
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0) return incomplete;
    credit.set(id, (credit.get(id) ?? 0) + 1);
  }
  if (!partial) {
    const occurrences = new Map<string, number>();
    for (const [index, id] of wireIds.entries()) {
      if (!rejections.has(index)) occurrences.set(id, (occurrences.get(id) ?? 0) + 1);
    }
    for (const [id, count] of credit) {
      const candidates = occurrences.get(id) ?? 0;
      if (count > candidates) return incomplete;
      // A partial success can credit unique IDs, but must not guess which duplicate content was stored.
      if (count < candidates) credit.delete(id);
    }
  }
  const delivered = new Set<number>();
  for (const [index, id] of wireIds.entries()) {
    if (rejections.has(index) || unresolved.has(index)) continue;
    const count = credit.get(id);
    if (!count) continue;
    delivered.add(index);
    if (count === 1) credit.delete(id);
    else credit.set(id, count - 1);
  }
  if (credit.size) return incomplete;
  return { rejected: rejections, delivered, warnings: ingestWarnings(warnings, wireIds, delivered) };
}

const WARNING_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const count = (value: unknown) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined);

/**
 * The server's ingest warnings for events this response settles as delivered (#412). Malformed entries are skipped,
 * never guessed; a code outside the known set passes through when it is a plain identifier.
 */
function ingestWarnings(value: unknown, wireIds: readonly string[], delivered: ReadonlySet<number>) {
  const result: LogbirdIngestWarning[] = [];
  if (!Array.isArray(value)) return result;
  // One normalization warning, three index cuts and two project policy warnings per event.
  for (const entry of value.slice(0, wireIds.length * 6)) {
    const { index, reason, code, sent, indexed, limit, cut } = object(entry);
    if (typeof index !== 'number' || !delivered.has(index) || typeof reason !== 'string') continue;
    const eventId = wireIds[index];
    if (eventId === undefined) continue;
    const ingestCode = typeof code === 'string' && WARNING_CODE.test(code) ? code : undefined;
    const field =
      ingestCode === 'targets_truncated'
        ? 'targets'
        : ingestCode === 'changes_truncated' || ingestCode === 'change_fields_truncated'
          ? 'changes'
          : 'event';
    const warning: LogbirdIngestWarning = { code: 'ingest_warning', field, eventId, index, reason: reason.slice(0, 256) };
    if (ingestCode) warning.ingestCode = ingestCode;
    for (const [key, number] of [
      ['sent', count(sent)],
      ['indexed', count(indexed)],
      ['limit', count(limit)],
      ['cut', count(cut)],
    ] as const)
      if (number !== undefined) warning[key] = number;
    result.push(warning);
  }
  return result;
}
