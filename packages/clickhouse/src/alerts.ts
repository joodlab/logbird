import { type AlertGroupBy, MAX_ALERT_GROUPS } from '@logbird/contracts';
import type { ClickHouseClient } from './client';
import { read } from './queries';
import { compileQuery, WEBHOOK_FILTER } from './query';

export const ALERT_MINUTE_MS = 60_000;
/** Events that occurred longer than this before they arrived never count. It also bounds the scan on the sort key. */
const LATENESS_MS = 24 * 3_600_000;
/** A profile may return partial results on overflow. An alert must never decide on those. */
const COMPLETE_READ = `SETTINGS read_overflow_mode = 'throw', read_overflow_mode_leaf = 'throw', result_overflow_mode = 'throw',
  timeout_overflow_mode = 'throw', timeout_overflow_mode_leaf = 'throw', group_by_overflow_mode = 'throw', sort_overflow_mode = 'throw'`;

/** Arrivals in `[from, to)`. */
export type ArrivalRange = { from: Date; to: Date };

/** The rules of webhook filters: RE2 regexes, and `now` is each event's arrival time. Throws QueryError. */
export const compileAlertQuery = (q: string) => compileQuery(q, undefined, WEBHOOK_FILTER);

/** Several filters in one statement: every bound value is a parameter, so renaming the placeholders keeps them apart. */
function filter(q: string, prefix: string) {
  const { sql, params } = compileAlertQuery(q);
  return {
    sql: `(${sql.replace(/\{(\w+):/g, `{${prefix}$1:`)})`,
    params: Object.fromEntries(Object.entries(params).map(([name, value]) => [`${prefix}${name}`, value])),
  };
}

const arrivals = `project_id = {project:String}
  AND received_at >= {from:DateTime64(3,'UTC')} AND received_at < {to:DateTime64(3,'UTC')}
  AND timestamp >= subtractMilliseconds({from:DateTime64(3,'UTC')}, ${LATENESS_MS})
  AND timestamp >= subtractMilliseconds(received_at, ${LATENESS_MS})
  AND timestamp < addDays({to:DateTime64(3,'UTC')}, 1)`;
const bounds = ({ from, to }: ArrivalRange) => ({ from: from.toISOString(), to: to.toISOString() });

/** Minutes between an arrival and the end of the range: 0 is the last minute. */
const AGE = `intDiv(toUnixTimestamp64Milli({to:DateTime64(3,'UTC')}) - 1 - toUnixTimestamp64Milli(received_at), ${ALERT_MINUTE_MS})`;

export type AlertMinute = { age: number; count: number; lastReceivedAt: Date };

/**
 * One scan for all ungrouped rules of a project: for each filter, its matches per minute of age, newest first. Minutes
 * without a match are left out.
 */
export async function alertMinutes(
  ch: ClickHouseClient,
  project: string,
  filters: readonly { q: string; from: Date }[],
  to: Date,
): Promise<AlertMinute[][]> {
  if (!filters.length) return [];
  const from = new Date(Math.min(...filters.map((entry) => +entry.from)));
  const compiled = filters.map((entry, index) => {
    const { sql, params } = filter(entry.q, `f${index}_`);
    return { sql: `${sql} AND received_at >= {f${index}_start:DateTime64(3,'UTC')}`, params, start: entry.from };
  });
  const rows = await read<Record<string, number>>(
    ch,
    `SELECT ${AGE} AS minute_age, ${compiled
      .map(({ sql }, i) => `countIf(${sql}) AS matched_${i}, maxIf(toUnixTimestamp64Milli(received_at), ${sql}) AS newest_${i}`)
      .join(', ')}
      FROM events WHERE ${arrivals} AND (${compiled.map(({ sql }) => `(${sql})`).join(' OR ')})
      GROUP BY minute_age ORDER BY minute_age ${COMPLETE_READ}`,
    {
      ...Object.assign({}, ...compiled.map(({ params }) => params)),
      ...Object.fromEntries(compiled.map(({ start }, i) => [`f${i}_start`, start.toISOString().replace('T', ' ').slice(0, -1)])),
      project,
      ...bounds({ from, to }),
    },
  );
  return filters.map((_, i) =>
    rows.flatMap((row) => {
      const count = Number(row[`matched_${i}`]);
      return count ? [{ age: Number(row.minute_age), count, lastReceivedAt: new Date(Number(row[`newest_${i}`])) }] : [];
    }),
  );
}

// PostgreSQL text cannot hold NUL, and the key is stored with the incident.
const plain = (column: string) => `replaceAll(${column}, char(0), '\uFFFD')`;
/** The same text as `encodeRecordPair` in packages/contracts, so `record:"<key>"` selects the group. */
const TARGET_KEYS = String.raw`arrayDistinct(arrayMap((t, i) -> concat(replaceAll(replaceAll(${plain('t')}, '\\', '\\\\'), ':', '\\:'), ':', ${plain('i')}), target_types, target_ids))`;
const GROUPS: Record<AlertGroupBy, { key: string; join: string }> = {
  actor: { key: plain('actor_id'), join: '' },
  tenant: { key: plain('tenant_id'), join: '' },
  ip: { key: plain('ip'), join: '' },
  source: { key: plain('toString(source)'), join: '' },
  target: { key: 'alert_target', join: `ARRAY JOIN ${TARGET_KEYS} AS alert_target` },
};

export type AlertGroup = { key: string; count: number; peak: number };

/**
 * The groups above `value` now, or in a window that ended in the last `sinceMinutes` (`peak`), plus the current count of
 * every key in `keep`. Largest first.
 */
export async function alertGroups(
  ch: ClickHouseClient,
  project: string,
  input: { q: string; groupBy: AlertGroupBy; windowMinutes: number; value: number; sinceMinutes: number; keep: readonly string[] },
  to: Date,
): Promise<AlertGroup[]> {
  const { windowMinutes, sinceMinutes, keep } = input;
  const { sql, params } = filter(input.q, 'f_');
  const { key, join } = GROUPS[input.groupBy];
  // A regular tick looks at one window. After a gap, slide it over the missed minutes.
  const slide = sinceMinutes > 2;
  const from = new Date(+to - (windowMinutes + (slide ? sinceMinutes : 0)) * ALERT_MINUTE_MS);
  const matches = `FROM events ${join} WHERE ${arrivals} AND ${sql} AND group_key != ''`;
  const counted = slide
    ? `SELECT group_key, sumIf(matched, minute_age < {window:UInt32}) AS current, maxIf(sliding, minute_age < {since:UInt32}) AS peak
        FROM (SELECT group_key, minute_age, matched, sum(matched) OVER (
            PARTITION BY group_key ORDER BY minute_age RANGE BETWEEN CURRENT ROW AND ${Math.trunc(windowMinutes) - 1} FOLLOWING) AS sliding
          FROM (SELECT ${key} AS group_key, ${AGE} AS minute_age, count() AS matched ${matches} GROUP BY group_key, minute_age))
        GROUP BY group_key`
    : `SELECT ${key} AS group_key, count() AS current, count() AS peak ${matches} GROUP BY group_key`;
  const rows = await read<{ group_key: string; current: number; peak: number }>(
    ch,
    `SELECT * FROM (${counted}) WHERE greatest(current, peak) > {value:UInt64} OR has({keep:Array(String)}, group_key)
      ORDER BY has({keep:Array(String)}, group_key) DESC, greatest(current, peak) DESC, group_key
      LIMIT ${MAX_ALERT_GROUPS + keep.length} ${COMPLETE_READ}`,
    { ...params, project, ...bounds({ from, to }), window: windowMinutes, since: sinceMinutes, value: input.value, keep: [...keep] },
  );
  return rows.map((row) => ({ key: row.group_key, count: Number(row.current), peak: Math.max(Number(row.current), Number(row.peak)) }));
}

export type AlertEvidence = { eventIds: string[]; from: Date; to: Date };

/** The newest matching event ids and the occurrence-time range of all matches, per group (or under '' without groups). */
export async function alertEvidence(
  ch: ClickHouseClient,
  project: string,
  input: { q: string; groupBy?: AlertGroupBy | null; keys?: readonly string[] },
  range: ArrivalRange,
): Promise<Map<string, AlertEvidence>> {
  const { sql, params } = filter(input.q, 'f_');
  const group = input.groupBy ? GROUPS[input.groupBy] : { key: "''", join: '' };
  const rows = await read<{ group_key: string; newest: [number, string][]; first: number; last: number }>(
    ch,
    `SELECT ${group.key} AS group_key,
        groupArraySorted(5)((-toUnixTimestamp64Milli(received_at), event_id)) AS newest,
        toUnixTimestamp64Milli(min(timestamp)) AS first, toUnixTimestamp64Milli(max(timestamp)) AS last
      FROM events ${group.join} WHERE ${arrivals} AND ${sql} ${input.groupBy ? 'AND has({keys:Array(String)}, group_key)' : ''}
      GROUP BY group_key ${COMPLETE_READ}`,
    { ...params, project, ...bounds(range), keys: [...(input.keys ?? [])] },
  );
  return new Map(
    rows.map((row) => [
      row.group_key,
      { eventIds: [...new Set(row.newest.map(([, id]) => id))], from: new Date(Number(row.first)), to: new Date(Number(row.last) + 1) },
    ]),
  );
}

/** Whether the project already had events before `time`, so a baseline that starts there is not just an empty past. */
export async function hasArrivalsBefore(ch: ClickHouseClient, project: string, time: Date) {
  const rows = await read<{ present: number }>(
    ch,
    `SELECT 1 AS present FROM events WHERE project_id = {project:String} AND received_at < {to:DateTime64(3,'UTC')}
      AND timestamp < addDays({to:DateTime64(3,'UTC')}, 1) LIMIT 1 ${COMPLETE_READ}`,
    { project, to: time.toISOString() },
  );
  return rows.length > 0;
}
