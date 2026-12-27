import type { SearchResponse } from '@logbird/sdk/read';
import { describe, expect, it, vi } from 'vitest';
import { changesSent, describeChange, describeValue } from './changes';
import { ViewerError, type ViewerSearch } from './client';
import { auditEvent, fakeClient, page, range } from './fixture';
import { causeFirst, createHistory, historyQuery, type HistorySource } from './history';

/** Answers each search with the next page (or error) and records what was asked. */
function paged(...answers: (SearchResponse | Error)[]) {
  const asked: ViewerSearch[] = [];
  const client = fakeClient({
    search: async (query) => {
      asked.push(query);
      const answer = answers.shift();
      if (!answer || answer instanceof Error) throw answer ?? new Error('no answer left');
      return answer;
    },
  });
  return { client, asked };
}
const activity: HistorySource = { kind: 'activity', period: range };
const ids = (history: ReturnType<typeof createHistory>) => history.getState().events.map((event) => event.id);

describe('historyQuery', () => {
  it('selects by id and quotes every value', () => {
    expect(historyQuery({ kind: 'activity' })).toBeUndefined();
    expect(historyQuery({ kind: 'record', record: { type: 'order:x', id: 'A" OR tenant:*' } })).toBe('record:"order\\\\:x:A\\" OR tenant:\\*"');
    expect(historyQuery({ kind: 'actor', actorId: 'usr_1', outcome: 'failure' })).toBe('actor:"usr_1" AND outcome:"failure"');
    expect(historyQuery({ kind: 'operation', operationId: 'op*' })).toBe('operation:"op\\*"');
    expect(historyQuery({ kind: 'activity', q: '-action:job.*', actions: ['article.*', 'member.invited'] })).toBe(
      '(-action:job.*) AND action:(article.* OR member.invited)',
    );
  });
  it('refuses a missing id or an open expression instead of reading more', () => {
    for (const source of [
      { kind: 'record', record: { type: 'article', id: ' ' } },
      { kind: 'actor', actorId: '' },
      { kind: 'operation', operationId: '' },
      { kind: 'activity', q: 'a) OR (b' },
      { kind: 'activity', actions: [] },
      { kind: 'activity', actions: ['x) OR (y'] },
    ] satisfies HistorySource[])
      expect(() => historyQuery(source)).toThrow();
  });
});

describe('paging', () => {
  it('reads every page with the window the first page stated', async () => {
    const { client, asked } = paged(
      page(['c', 'b'], { nextCursor: 'n1', total: 3 }),
      // An id stored twice is listed once.
      page(['b', 'a'], { total: 3 }),
    );
    const history = createHistory(client, { kind: 'activity', period: { days: 7 } }, { pageSize: 2 });
    await history.refresh();
    expect(asked[0]).toMatchObject({ limit: 2, order: 'desc' });
    expect(asked[0]).not.toHaveProperty('to');
    expect(history.getState()).toMatchObject({ total: 3, totalExact: true, hasMore: true, range });
    await history.loadMore();
    expect(asked[1]).toMatchObject({ ...range, cursor: 'n1', limit: 2 });
    expect(ids(history)).toEqual(['c', 'b', 'a']);
    expect(history.getState()).toMatchObject({ total: 3, totalExact: true, hasMore: false });
    await history.loadMore();
    expect(asked).toHaveLength(2);
  });

  it('fails a page that cannot be trusted and keeps what was loaded', async () => {
    const other = { ...range, to: '2026-12-02T00:00:00.000Z' };
    for (const bad of [
      page(['a'], { range: other }),
      page(['a'], { range: undefined }),
      page(['a'], { nextCursor: 'n1' }),
      page([], { data: [auditEvent('a', { timestamp: range.to })] }),
    ]) {
      const { client } = paged(page(['b'], { nextCursor: 'n1', total: 2 }), bad);
      const history = createHistory(client, activity);
      await history.refresh();
      await history.loadMore();
      expect(history.getState()).toMatchObject({ status: 'error', error: { code: 'response_invalid' }, hasMore: true });
      expect(ids(history)).toEqual(['b']);
    }
  });

  it('says when a count is only a lower bound', async () => {
    const counted = async (given: Partial<SearchResponse>) => {
      const { client } = paged(page(['a', 'b'], { nextCursor: 'n1', ...given }));
      const history = createHistory(client, activity);
      await history.refresh();
      const { total, totalExact } = history.getState();
      return [total, totalExact];
    };
    expect(await counted({ total: 10_001, totalExact: false })).toEqual([10_001, false]);
    expect(await counted({ total: 10_001, totalExact: undefined })).toEqual([10_001, false]);
    expect(await counted({ total: 40, totalExact: undefined })).toEqual([40, true]);
    // More pages follow, so a count of the loaded events cannot be exact.
    expect(await counted({ total: 2, totalExact: true })).toEqual([3, false]);
  });

  it('reads everything available from the oldest event to the end of the searchable range', async () => {
    const { client, asked } = paged(page(['a']));
    const history = createHistory(client, { kind: 'record', record: { type: 'article', id: 'art_1' } });
    await history.refresh();
    expect(asked[0]).toMatchObject({ from: range.from, to: '2299-12-31T23:59:59.999Z' });
    expect(history.getState().horizon?.retentionDays).toBe(90);
    const empty = createHistory(
      fakeClient({ horizon: async () => ({ retentionDays: 30, oldestEventAt: null }), search: () => Promise.reject(new Error('not needed')) }),
      {
        kind: 'actor',
        actorId: 'x',
      },
    );
    await empty.refresh();
    expect(empty.getState()).toMatchObject({ status: 'ready', events: [], total: 0, hasMore: false });
  });

  it('retries the page that failed, and clears everything once access is lost', async () => {
    const { client, asked } = paged(
      page(['b'], { nextCursor: 'n1', total: 2 }),
      new ViewerError('unavailable'),
      page(['a'], { nextCursor: 'n2', total: 3 }),
      new ViewerError('unauthorized'),
      page(['z']),
    );
    const history = createHistory(client, activity);
    await history.refresh();
    await history.loadMore();
    expect(ids(history)).toEqual(['b']);
    await history.retry();
    expect(asked[2]?.cursor).toBe('n1');
    expect(ids(history)).toEqual(['b', 'a']);
    await history.loadMore();
    expect(history.getState()).toMatchObject({ status: 'error', events: [], hasMore: false, error: { code: 'unauthorized' } });
    await history.retry();
    expect(asked[4]).not.toHaveProperty('cursor');
    expect(ids(history)).toEqual(['z']);
  });

  it('starts with the first subscriber, stops with the last and ignores a late answer', async () => {
    const signals: AbortSignal[] = [];
    const answers: ((value: SearchResponse) => void)[] = [];
    const client = fakeClient({
      search: (_query, signal) =>
        new Promise((resolve) => {
          if (signal) signals.push(signal);
          answers.push(resolve);
        }),
    });
    const history = createHistory(client, activity);
    expect(signals).toHaveLength(0);
    history.subscribe(() => {})();
    expect(signals[0]?.aborted).toBe(true);
    const seen = vi.fn();
    const stop = history.subscribe(seen);
    answers[1]?.(page(['new']));
    await vi.waitFor(() => expect(ids(history)).toEqual(['new']));
    answers[0]?.(page(['late']));
    await Promise.resolve();
    expect(ids(history)).toEqual(['new']);
    expect(seen).toHaveBeenCalled();
    stop();
  });
});

it('lists a cause before its effects only within the same millisecond', () => {
  const at = (id: string, parentEventId: string, timestamp = '2026-11-10T10:00:00.000Z') => auditEvent(id, { timestamp, context: { parentEventId } });
  const order = (...events: ReturnType<typeof at>[]) => causeFirst(events).map((event) => event.id);
  expect(order(at('a', 'c'), at('b', ''), at('c', 'b'))).toEqual(['b', 'c', 'a']);
  expect(order(at('a', 'b', '2026-11-10T10:00:00.000Z'), at('b', '', '2026-11-10T10:00:00.001Z'))).toEqual(['a', 'b']);
  expect(order(at('a', 'b'), at('b', 'a')).sort()).toEqual(['a', 'b']);
});

describe('changes', () => {
  it('tells recorded values apart by kind', () => {
    const shown = (...given: Parameters<typeof describeValue>) => {
      const { state, text, uncertain } = describeValue(...given);
      return [state, text, uncertain];
    };
    expect(shown('10', 'number')).toEqual(['text', '10', false]);
    expect(shown('10', 'string')).toEqual(['text', '"10"', false]);
    expect(shown('10')).toEqual(['text', '10', true]);
    expect(shown('null', 'null')).toEqual(['null', '', false]);
    expect(shown('null', 'string')).toEqual(['text', '"null"', false]);
    expect(shown('', 'absent')).toEqual(['not_set', '', false]);
    expect(shown('', 'string')).toEqual(['empty', '', false]);
    expect(shown('')).toEqual(['empty_or_not_set', '', false]);
    expect(shown('[redacted]', 'string')).toEqual(['hidden', '', false]);
  });
  it('marks whole words that differ, and both sides still hold the full text', () => {
    const { parts, type } = describeChange({
      field: 'title',
      before: 'قائمة الغداء اليوم',
      after: 'قائمة العشاء اليوم',
      beforeKind: 'string',
      afterKind: 'string',
    });
    expect(type).toBe('changed');
    expect(parts?.before).toEqual({ start: 'قائمة ', changed: 'الغداء', end: ' اليوم' });
    expect(Object.values(parts?.after ?? {}).join('')).toBe('قائمة العشاء اليوم');
    const repeated = describeChange({ field: 'f', before: 'a a', after: 'a a a', beforeKind: 'string', afterKind: 'string' }).parts;
    expect([Object.values(repeated?.before ?? {}).join(''), Object.values(repeated?.after ?? {}).join('')]).toEqual(['a a', 'a a a']);
  });
  it('separates a first value, a removed value and a change', () => {
    const type = (before: string, after: string, beforeKind?: 'absent' | 'string', afterKind?: 'absent' | 'string') =>
      describeChange({ field: 'f', before, after, beforeKind, afterKind }).type;
    expect(type('', 'x', 'absent', 'string')).toBe('set');
    expect(type('x', '', 'string', 'absent')).toBe('removed');
    expect(type('', '', 'absent', 'absent')).toBe('changed');
    expect(type('', 'x')).toBe('changed');
  });
  it('reports how many changes were sent when fewer are stored', () => {
    const changes = [{ field: 'a', before: '', after: '1' }];
    expect(changesSent(auditEvent('a', { changes, attributes: { 'logbird.truncated.changes': '300' } }))).toBe(300);
    expect(changesSent(auditEvent('a', { changes }))).toBeNull();
  });
});
