import { describe, expect, it } from 'vitest';
import { MAX_RECENT, parseRecent, pushRecent, type RecentQuery } from './recent-queries';

describe('pushRecent', () => {
  it('puts the newest first and de-duplicates per language', () => {
    let items: RecentQuery[] = [];
    items = pushRecent(items, 'outcome:failure', 'query', 1);
    items = pushRecent(items, "outcome = 'failure'", 'sql', 2);
    items = pushRecent(items, '  outcome:failure ', 'query', 3);
    expect(items).toEqual([
      { q: 'outcome:failure', lang: 'query', at: 3 },
      { q: "outcome = 'failure'", lang: 'sql', at: 2 },
    ]);
  });

  it('ignores empty queries and keeps at most MAX_RECENT', () => {
    let items: RecentQuery[] = [];
    for (let i = 0; i < MAX_RECENT + 5; i += 1) items = pushRecent(items, `attempt:>${i}`, 'query', i);
    expect(pushRecent(items, '   ', 'query')).toBe(items);
    expect(items).toHaveLength(MAX_RECENT);
    expect(items[0]?.q).toBe(`attempt:>${MAX_RECENT + 4}`);
  });

  it('keeps the attribute meaning of entries saved before change pairs, and the pairs of new ones', () => {
    const old: RecentQuery[] = [
      { q: 'change.after:status:PUBLISHED action:"change.after:x"', lang: 'query', at: 2 },
      { q: "attributes['change.after'] = 'x'", lang: 'sql', at: 1 },
    ];
    const items = parseRecent(JSON.stringify(old));
    expect(items.map(({ q }) => q)).toEqual(['attr.change.after:status:PUBLISHED action:"change.after:x"', old[1]?.q]);
    const next = pushRecent(items, 'change.after:status:PUBLISHED', 'query', 3);
    expect(parseRecent(JSON.stringify(next))).toEqual(next);
  });
});
