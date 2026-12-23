import type { RequestCounts } from '@logbird/database';
import { expect, it, vi } from 'vitest';
import { createRequestCounts, defaultLimits } from './usage-metering';

it('limits nothing unless an operator sets a limit', () => {
  expect(defaultLimits).toEqual({ events: null, queries: null });
});

it('adds counts up between writes and keeps them through a failed one', async () => {
  const written: [string, RequestCounts][] = [];
  const write = vi.fn(async (id: string, counts: RequestCounts) => {
    if (write.mock.calls.length === 1) throw new Error('QA outage');
    written.push([id, counts]);
  });
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const counts = createRequestCounts({ write, intervalMs: 60_000 });
  counts.add('one', { queries: 1 });
  counts.add('one', { queries: 1, rateLimitedRequests: 1 });
  counts.add('two', { refusedEvents: 5 });
  await counts.flush();
  expect(written).toEqual([['two', { queries: 0, refusedQueries: 0, refusedEvents: 5, rateLimitedRequests: 0 }]]);
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('usage.request_counts_failed'));
  counts.add('one', { queries: 1 });
  await counts.flush();
  await counts.flush();
  expect(written.slice(1)).toEqual([['one', { queries: 3, refusedQueries: 0, refusedEvents: 0, rateLimitedRequests: 1 }]]);
  log.mockRestore();
});
