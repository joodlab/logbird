import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { list } = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('@/lib/api/client', () => ({ api: { entities: { list } } }));

import { entitySeenQuery, eventsInfiniteQuery, keepPreviousInProject, keys } from './queries';

describe('keepPreviousInProject', () => {
  const previous = { pages: [{ data: [{ id: 'evt_from_a' }] }] };

  it('keeps the previous result while the same project loads a new search', () => {
    const keep = keepPreviousInProject('proj_a');
    expect(keep(previous, { queryKey: [...keys.project('proj_a'), 'events', '24h', '', 'query'] })).toBe(previous);
  });

  it('never carries one project’s result into another while it loads', () => {
    const keep = keepPreviousInProject('proj_b');
    expect(keep(previous, { queryKey: [...keys.project('proj_a'), 'events', '24h', '', 'query'] })).toBeUndefined();
    expect(keep(previous, { queryKey: ['workspace-activity', '24h', ''] })).toBeUndefined();
    expect(keep(previous, undefined)).toBeUndefined();
  });

  it('is what the explorer’s events query uses', () => {
    const options = eventsInfiniteQuery('proj_b', '24h', '');
    const placeholder = options.placeholderData as unknown as (p: unknown, q?: { queryKey: readonly unknown[] }) => unknown;
    expect(placeholder(previous, { queryKey: eventsInfiniteQuery('proj_a', '24h', '').queryKey })).toBeUndefined();
    expect(placeholder(previous, { queryKey: eventsInfiniteQuery('proj_b', '7d', '').queryKey })).toBe(previous);
  });
});

describe('entitySeenQuery (#285)', () => {
  const seen = { firstSeen: '2026-01-01T00:00:00.000Z', lastSeen: '2026-01-02T00:00:00.000Z' };
  const row = (id: string, type: string) => ({ kind: 'target' as const, id, type, name: '', events: 2, ...seen });
  const read = (id: string, type?: string) => new QueryClient().fetchQuery({ ...entitySeenQuery('proj_a', 'target', id, type), retry: false });
  afterEach(() => list.mockReset());

  it('asks the directory for the exact id, so an empty-type record needs no type filter', async () => {
    list.mockResolvedValue({ data: [row(':7', '')], nextCursor: null });
    expect(await read(':7', '')).toEqual(seen);
    expect(list).toHaveBeenCalledWith('proj_a', { kind: 'target', id: ':7', type: '', limit: 1 }, expect.anything());
  });

  it('is null when the directory does not list the id, or answers with another entity', async () => {
    list.mockResolvedValue({ data: [], nextCursor: null });
    expect(await read(':7', '')).toBeNull();
    list.mockResolvedValue({ data: [row('page::7', 'page')], nextCursor: null });
    expect(await read(':7', '')).toBeNull();
  });
});
