import { describe, expect, it } from 'vitest';
import {
  compareLiveKey,
  compareNewestFirst,
  LIVE_CAP,
  LIVE_LIMIT,
  LIVE_MAX_PAGES,
  type LiveKey,
  liveCountLabel,
  mergeLivePoll,
  newestArrival,
  placeLiveRows,
  readLivePoll,
} from './live-tail';

type Row = { id: string; timestamp: string; receivedAt: string };
const at = (id: string, minute: number, received = minute): Row => ({
  id,
  timestamp: new Date(Date.UTC(2026, 0, 1, 12, minute)).toISOString(),
  receivedAt: new Date(Date.UTC(2026, 0, 1, 12, received)).toISOString(),
});
const FROM = Date.UTC(2026, 0, 1, 11, 0);
const ids = (rows: readonly { id: string }[]) => rows.map((r) => r.id);

describe('mergeLivePoll (#76, #201)', () => {
  it('counts each new event once across overlapping polls', () => {
    const first = mergeLivePoll([], [at('a', 3), at('b', 2)], { fromMs: FROM, known: new Set() });
    // `since` is inclusive: the next poll repeats the newest arrivals.
    const second = mergeLivePoll(first.rows, [at('c', 4), at('a', 3), at('b', 2)], { fromMs: FROM, known: new Set() });
    expect(ids(second.added)).toEqual(['c']);
    expect(ids(second.rows)).toEqual(['c', 'a', 'b']);
    // 150 distinct events over repeated polls count 150, never more.
    let rows: Row[] = [];
    for (let poll = 0; poll < 3; poll++) {
      const batch = Array.from({ length: 100 }, (_, i) => at(`e${poll * 50 + i}`, 5));
      rows = mergeLivePoll(
        rows,
        batch.filter((e) => Number(e.id.slice(1)) < 150),
        { fromMs: FROM, known: new Set() },
      ).rows;
    }
    expect(rows).toHaveLength(150);
  });

  it('skips rows a loaded page already holds and duplicates within one answer', () => {
    const { rows } = mergeLivePoll([], [at('a', 3), at('a', 3), at('p', 2)], { fromMs: FROM, known: new Set(['p']) });
    expect(ids(rows)).toEqual(['a']);
  });

  it('drops late arrivals that occurred before the range start', () => {
    const yesterday = { id: 'old', timestamp: new Date(FROM - 86_400_000).toISOString(), receivedAt: at('x', 9).receivedAt };
    const { rows, added } = mergeLivePoll([], [yesterday, at('new', 9)], { fromMs: FROM, known: new Set() });
    expect(ids(rows)).toEqual(['new']);
    expect(ids(added)).toEqual(['new']);
  });

  it('caps the streamed rows, newest arrivals first', () => {
    const many = Array.from({ length: LIVE_CAP + 5 }, (_, i) => at(`r${i}`, 1));
    expect(mergeLivePoll([], many, { fromMs: FROM, known: new Set() }).rows).toHaveLength(LIVE_CAP);
  });
});

describe('placeLiveRows (#201)', () => {
  const page1 = [at('p9', 9), at('p8', 8), at('p6', 6)];
  const page2 = [at('p4', 4), at('p2', 2)];

  it('puts a late arrival where its occurrence time belongs, not above newer rows', () => {
    const placed = placeLiveRows([page1, page2], [at('new', 10), at('late', 7, 20)], true);
    expect(ids(placed.flat())).toEqual(['new', 'p9', 'p8', 'late', 'p6', 'p4', 'p2']);
  });

  it('holds back a row older than everything loaded while more pages exist, then appends it on the last page', () => {
    expect(ids(placeLiveRows([page1], [at('older', 1, 20)], true).flat())).toEqual(['p9', 'p8', 'p6']);
    expect(ids(placeLiveRows([page1], [at('older', 1, 20)], false).flat())).toEqual(['p9', 'p8', 'p6', 'older']);
  });

  it('never repeats a row a page already holds, and never reorders loaded rows', () => {
    const placed = placeLiveRows([page1, page2], [at('p8', 8), at('mid', 5)], false);
    expect(ids(placed[0] ?? [])).toEqual(['p9', 'p8', 'p6']);
    expect(ids(placed[1] ?? [])).toEqual(['mid', 'p4', 'p2']);
  });

  it('breaks equal timestamps by id, descending, as the search does', () => {
    const placed = placeLiveRows([[at('b', 5), at('a', 5)]], [at('ab', 5)], false);
    expect(ids(placed.flat())).toEqual(['b', 'ab', 'a']);
    expect(compareNewestFirst(at('b', 5), at('a', 5))).toBeLessThan(0);
  });

  it('works with nothing loaded yet', () => {
    expect(ids(placeLiveRows([], [at('a', 1)], false).flat())).toEqual(['a']);
  });
});

describe('live counter', () => {
  it('marks a count that may have missed arrivals', () => {
    const fmt = (n: number) => String(n);
    expect(liveCountLabel(12, false, fmt)).toBe('12 new since live started');
    expect(liveCountLabel(200, true, fmt)).toBe('200+ new since live started');
  });

  it('advances from the newest arrival', () => {
    expect(newestArrival([at('a', 1, 3), at('b', 9, 2)])).toBe(at('a', 1, 3).receivedAt);
    expect(newestArrival([])).toBeUndefined();
  });
});

describe('readLivePoll (#76)', () => {
  const SAME_MS = new Date(Date.UTC(2026, 0, 1, 12, 5)).toISOString();
  const burst = (n: number, receivedAt = SAME_MS) =>
    Array.from({ length: n }, (_, i) => ({ id: `evt_${String(i).padStart(4, '0')}`, timestamp: receivedAt, receivedAt }));
  /** The endpoint: `receivedAt >= since`, newest `(receivedAt, id)` first, strictly before the cursor, `limit` rows. */
  const server = (stored: Row[], since: string) => {
    const calls: (LiveKey | undefined)[] = [];
    const fetchPage = async (before: LiveKey | undefined) => {
      calls.push(before);
      return stored
        .filter((e) => e.receivedAt >= since && (!before || compareLiveKey(e, before) < 0))
        .sort((a, b) => compareLiveKey(b, a))
        .slice(0, LIVE_LIMIT);
    };
    return { calls, fetchPage };
  };

  it('reads a 1,000-event burst that arrived in one millisecond completely, each id once', async () => {
    const stored = burst(1000);
    const { calls, fetchPage } = server(stored, SAME_MS);
    const poll = await readLivePoll(fetchPage, { limit: LIVE_LIMIT, maxPages: LIVE_MAX_PAGES });
    expect(poll.complete).toBe(true);
    expect(new Set(ids(poll.rows)).size).toBe(1000);
    expect(poll.rows).toHaveLength(1000);
    // Five full pages, then an empty one closes the burst.
    expect(calls).toHaveLength(6);
    expect(calls[1]).toEqual({ receivedAt: SAME_MS, id: 'evt_0800' });
    expect(poll.newest).toEqual({ receivedAt: SAME_MS, id: 'evt_0999' });
    // Every streamed row counts once: the counter equals the distinct new ids.
    expect(mergeLivePoll([], poll.rows, { fromMs: FROM, known: new Set() }).added).toHaveLength(1000);
  });

  it('stops paging at what the previous poll read, instead of re-reading the burst every poll', async () => {
    const stored = [...burst(1000), at('late', 6, 6)];
    const { calls, fetchPage } = server(stored, SAME_MS);
    const poll = await readLivePoll(fetchPage, {
      limit: LIVE_LIMIT,
      maxPages: LIVE_MAX_PAGES,
      seen: { receivedAt: SAME_MS, id: 'evt_0999' },
    });
    expect(calls).toHaveLength(1);
    expect(poll.complete).toBe(true);
    expect(poll.rows[0]?.id).toBe('late');
  });

  it('reports an incomplete poll when arrivals outnumber what the tail keeps', async () => {
    const { fetchPage } = server(burst(LIVE_CAP + 1), SAME_MS);
    const poll = await readLivePoll(fetchPage, { limit: LIVE_LIMIT, maxPages: LIVE_MAX_PAGES });
    expect(poll.complete).toBe(false);
    expect(poll.rows).toHaveLength(LIVE_CAP);
  });

  it('reports an incomplete poll from a server that ignores the cursor, without looping', async () => {
    const stored = burst(LIVE_LIMIT * 2);
    let calls = 0;
    const poll = await readLivePoll(
      async () => {
        calls++;
        return stored.slice(0, LIVE_LIMIT);
      },
      { limit: LIVE_LIMIT, maxPages: LIVE_MAX_PAGES },
    );
    expect(poll.complete).toBe(false);
    expect(calls).toBe(2);
  });

  it('orders ids by code point, as ClickHouse compares bytes', () => {
    const k = (id: string): LiveKey => ({ id, receivedAt: SAME_MS });
    // U+FF21 sorts before U+1F600 by code point, after it by UTF-16 unit.
    expect(compareLiveKey(k('Ａ'), k('\u{1F600}'))).toBeLessThan(0);
    expect(compareLiveKey(k('a'), k('ab'))).toBeLessThan(0);
    expect(compareLiveKey(k('b'), k('a'))).toBeGreaterThan(0);
    expect(compareLiveKey({ id: 'z', receivedAt: '2026-01-01T00:00:00.000Z' }, { id: 'a', receivedAt: '2026-01-01T00:00:00.001Z' })).toBeLessThan(0);
  });
});
