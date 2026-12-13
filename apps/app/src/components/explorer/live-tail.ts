import type { AuditEvent } from '@logbird/contracts';

/** The most rows one live request asks for (the endpoint's maximum). A full answer is followed by the next older page. */
export const LIVE_LIMIT = 200;
/** The most streamed rows kept. */
export const LIVE_CAP = 2000;
/** The most pages one poll reads: more arrivals than the tail keeps reload the search instead. */
export const LIVE_MAX_PAGES = LIVE_CAP / LIVE_LIMIT;

type Placed = Pick<AuditEvent, 'id' | 'timestamp'>;

/** The explorer's order: newest occurrence first, ties by event id (descending), as the events search sorts. */
export function compareNewestFirst(a: Placed, b: Placed): number {
  const at = Date.parse(a.timestamp);
  const bt = Date.parse(b.timestamp);
  if (at !== bt) return bt - at;
  return a.id === b.id ? 0 : a.id < b.id ? 1 : -1;
}

/** A row's place in the live endpoint's order: arrival, then event id. */
export type LiveKey = Pick<AuditEvent, 'id' | 'receivedAt'>;

/** UTF-8 byte order (ClickHouse compares strings by bytes), which is code point order, not UTF-16 unit order. */
function compareText(a: string, b: string): number {
  if (a === b) return 0;
  const x = a[Symbol.iterator]();
  const y = b[Symbol.iterator]();
  for (;;) {
    const p = x.next();
    const q = y.next();
    if (p.done || q.done) return p.done ? (q.done ? 0 : -1) : 1;
    const d = (p.value.codePointAt(0) ?? 0) - (q.value.codePointAt(0) ?? 0);
    if (d) return d;
  }
}
/** Ascending `(receivedAt, id)`; the live endpoint answers in the reverse. */
export function compareLiveKey(a: LiveKey, b: LiveKey): number {
  const t = Date.parse(a.receivedAt) - Date.parse(b.receivedAt);
  return t || compareText(a.id, b.id);
}

/**
 * Read every arrival of one poll without gaps (#76). The endpoint answers newest arrivals first and at most `limit` rows,
 * so a full answer is followed by the next older page (`beforeReceivedAt` + `beforeId`, the keyset of the answer's last
 * row) until a short page, or a page reaching `seen`, the newest row the previous poll read (everything up to it was read
 * then). A burst of arrivals in one millisecond pages like any other. `complete` is false when `maxPages` ran out or the
 * server did not move past the cursor (one without keyset paging): older arrivals may then be missing.
 */
export async function readLivePoll<T extends LiveKey>(
  fetchPage: (before: LiveKey | undefined) => Promise<readonly T[]>,
  options: { limit: number; maxPages: number; seen?: LiveKey | null },
): Promise<{ rows: T[]; complete: boolean; newest: LiveKey | undefined }> {
  const rows: T[] = [];
  let before: LiveKey | undefined;
  for (let page = 0; page < options.maxPages; page++) {
    const data = await fetchPage(before);
    rows.push(...data);
    const last = data.at(-1);
    if (data.length < options.limit || !last) return { rows, complete: true, newest: newestKey(rows) };
    if (options.seen && compareLiveKey(last, options.seen) <= 0) return { rows, complete: true, newest: newestKey(rows) };
    if (before && compareLiveKey(last, before) >= 0) break;
    before = { receivedAt: last.receivedAt, id: last.id };
  }
  return { rows, complete: false, newest: newestKey(rows) };
}
function newestKey(rows: readonly LiveKey[]): LiveKey | undefined {
  let max: LiveKey | undefined;
  for (const r of rows) if (!max || compareLiveKey(r, max) > 0) max = r;
  return max && { receivedAt: max.receivedAt, id: max.id };
}

export function newestArrival(events: readonly Pick<AuditEvent, 'receivedAt'>[]): string | undefined {
  return events.reduce<string | undefined>((max, e) => (!max || e.receivedAt > max ? e.receivedAt : max), undefined);
}

/**
 * Merge one poll into the streamed rows (#76, #201). The tail discovers rows by arrival, but only rows whose occurrence
 * time is inside the range belong to the search: a late arrival dated before the range start is dropped. Rows already
 * on a loaded page or already streamed are never added twice, so the count of streamed rows is the number of distinct
 * new events. Newest arrivals first, capped.
 */
export function mergeLivePoll<T extends Placed>(
  streamed: readonly T[],
  incoming: readonly T[],
  options: { fromMs: number; known: ReadonlySet<string> },
): { rows: T[]; added: T[] } {
  const seen = new Set(options.known);
  for (const e of streamed) seen.add(e.id);
  const added: T[] = [];
  for (const e of incoming) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    if (Date.parse(e.timestamp) < options.fromMs) continue;
    added.push(e);
  }
  return { rows: added.length ? [...added, ...streamed].slice(0, LIVE_CAP) : [...streamed], added };
}

/**
 * Place streamed rows among the loaded pages by occurrence time instead of above them (#201). Each goes into the first
 * page whose last row it sorts before, before the first row it sorts before (loaded rows are never reordered). A row
 * older than everything loaded waits for the page that will contain it while more pages exist; with none left it closes
 * the last page. Rows a page already has are not repeated. Returns the pages with streamed rows inserted.
 */
export function placeLiveRows<T extends Placed>(pages: readonly (readonly T[])[], streamed: readonly T[], hasMore: boolean): T[][] {
  const out = pages.map((page) => [...page]);
  if (!streamed.length) return out;
  const loaded = new Set(out.flatMap((page) => page.map((e) => e.id)));
  const pending = streamed.filter((e) => !loaded.has(e.id)).sort(compareNewestFirst);
  for (const e of pending) {
    let target = out.findIndex((page) => {
      const last = page.at(-1);
      return last !== undefined && compareNewestFirst(e, last) < 0;
    });
    if (target < 0) {
      if (hasMore) continue;
      if (out.length === 0) out.push([]);
      target = out.length - 1;
    }
    const page = out[target] as T[];
    const at = page.findIndex((row) => compareNewestFirst(e, row) < 0);
    page.splice(at < 0 ? page.length : at, 0, e);
  }
  return out;
}

/** "12 new since live started", or "200+ new …" after a poll that may have left arrivals out. */
export function liveCountLabel(count: number, gap: boolean, format: (n: number) => string): string {
  return `${format(count)}${gap ? '+' : ''} new since live started`;
}
