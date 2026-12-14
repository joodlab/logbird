import { QUERY_FIELDS } from '@logbird/contracts';
import { columns } from './query';

/**
 * An event sent its own usable `occurredAt` (#380): the stored payload carries a value, and ingest did not reject it.
 * A missing, null or empty value uses receive time without a warning; an unusable one is stored at receive time with
 * `attributes['logbird.occurredAt.rejected']` (docs/SPEC.md §3). Both count as not provided.
 */
export const OCCURRED_AT_SUPPLIED = `JSONExtractRaw(payload,'occurredAt') NOT IN ('','null','""') AND NOT mapContains(attributes,'logbird.occurredAt.rejected')`;

/** The key whose share comes from the payload (`OCCURRED_AT_SUPPLIED`), not from its always-filled column. */
export const OCCURRED_AT_KEY = 'occurredAt';

/**
 * The core fields the Fields page reports, as one scan (#336): one aggregate set per distinct column, shared by a key
 * and its aliases, in `columns` order. Slot `i` selects `n{i}`, `d{i}`, `s{i}` and `l{i}` (events carrying the field,
 * distinct values, up to five samples, last time carried). `occurredAt` has no slot: see `OCCURRED_AT_SUPPLIED`.
 */
export function coreFieldScan() {
  const slots = new Map<string, number>();
  const select: string[] = [];
  const keys: { key: string; slot: number | null }[] = [];
  for (const [key, col] of Object.entries(columns)) {
    // Of the array columns only `target` (target_ids) is reported: "At least one record it touched" is a recommended
    // envelope field. An event carries it when it has a non-empty target id, exactly what the `target:*` filter matches.
    const array = QUERY_FIELDS.find((f) => f.column === col)?.type === 'array';
    if ((array && key !== 'target') || key === 'env') continue;
    // Query fields added later are not reported here.
    if (key === 'impersonator.name' || key === 'impersonator.id') continue;
    if (key === OCCURRED_AT_KEY) {
      keys.push({ key, slot: null });
      continue;
    }
    let slot = slots.get(col);
    if (slot === undefined) {
      slot = slots.size;
      slots.set(col, slot);
      const value = `toString(${col})`;
      const ids = `arrayFilter(x -> x!='', ${col})`;
      select.push(
        array
          ? `countIf(notEmpty(${ids})) n${slot},uniqArray(${ids}) d${slot},groupUniqArrayArray(5)(${ids}) s${slot},maxOrNullIf(timestamp,notEmpty(${ids})) l${slot}`
          : `countIf(${value}!='') n${slot},uniqIf(${col},${value}!='') d${slot},groupUniqArrayIf(5)(${value},${value}!='') s${slot},maxOrNullIf(timestamp,${value}!='') l${slot}`,
      );
    }
    keys.push({ key, slot });
  }
  return { select: select.join(','), keys };
}
