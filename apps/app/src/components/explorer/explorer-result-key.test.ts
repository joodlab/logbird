import { describe, expect, it } from 'vitest';
import { eventsInfiniteQuery, histogramQuery } from '@/lib/api/queries';
import { scopedQuery } from '@/lib/query-language';
import { Route } from '@/routes/_authed/_workspace/p.$projectId.events';
import { explorerResultKey } from './explorer';

it.each([
  { q: '  ', lang: 'query' },
  { q: '  action:booked ', lang: 'query' },
  { q: "  action = 'booked' ", lang: 'sql' },
] as const)('prefetches the exact unscoped Explorer query and histogram for "$q"', ({ q, lang }) => {
  const deps = Route.options.loaderDeps?.({ search: { q, lang, range: '24h' } });
  const effective = scopedQuery('', q).q;
  expect(effective).toBe(q);
  if (!deps || effective === null) throw new Error('Missing Events query');
  expect(eventsInfiniteQuery('p1', '24h', deps.q, deps.lang).queryKey).toEqual(eventsInfiniteQuery('p1', '24h', effective, lang).queryKey);
  expect(histogramQuery('p1', '24h', deps.q, deps.lang).queryKey).toEqual(histogramQuery('p1', '24h', effective, lang).queryKey);
});

describe('explorerResultKey', () => {
  it('changes between two entity profiles even when the typed query stays empty', () => {
    // Entity pages pass a baseQuery; q is '' on both, so only the effective query differs.
    expect(explorerResultKey('p1', '24h', 'actor:"a"', 'query')).not.toBe(explorerResultKey('p1', '24h', 'actor:"b"', 'query'));
  });

  it('changes when only the project changes', () => {
    expect(explorerResultKey('p1', '24h', '', 'query')).not.toBe(explorerResultKey('p2', '24h', '', 'query'));
  });

  it('changes with the range and, when there is a query, with the language', () => {
    expect(explorerResultKey('p1', '24h', 'x', 'query')).not.toBe(explorerResultKey('p1', '7d', 'x', 'query'));
    expect(explorerResultKey('p1', '24h', 'x', 'query')).not.toBe(explorerResultKey('p1', '24h', 'x', 'sql'));
  });

  it('ignores the language when there is no query to parse', () => {
    expect(explorerResultKey('p1', '24h', '', 'query')).toBe(explorerResultKey('p1', '24h', '', 'sql'));
  });
});
