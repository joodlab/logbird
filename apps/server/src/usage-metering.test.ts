import type { RequestCounts } from '@logbird/database';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRequestCounts, limitPolicy } from './usage-metering';

const NONE: RequestCounts = { queries: 0, refusedQueries: 0, refusedEvents: 0, rateLimitedRequests: 0 };
const DECEMBER = '2026-12-01T00:00:00.000Z';
const JANUARY = '2027-01-01T00:00:00.000Z';
let written: [string, string, RequestCounts][];
let outcomes: ('failed' | 'uncertain')[];
/** Succeeds unless `outcomes` says otherwise. */
const write = async (id: string, month: Date, counts: RequestCounts) => {
  const outcome = outcomes.shift();
  if (outcome === 'failed') throw new Error('QA outage');
  written.push([id, month.toISOString(), counts]);
  return outcome ?? ('written' as const);
};
const create = () => createRequestCounts({ write, intervalMs: 60_000 });

beforeEach(() => {
  written = [];
  outcomes = [];
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-31T23:59:59.000Z') });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('limits nothing and knows no plan unless an operator configures one', () => {
  expect(limitPolicy).toEqual({ defaults: { events: null, queries: null }, plans: [] });
});

it('adds counts up between writes and keeps them through a failed one', async () => {
  const counts = create();
  counts.add('one', { queries: 1 });
  counts.add('one', { queries: 1, rateLimitedRequests: 1 });
  counts.add('two', { refusedEvents: 5 });
  outcomes = ['failed'];
  await counts.flush();
  expect(written).toEqual([['two', DECEMBER, { ...NONE, refusedEvents: 5 }]]);
  expect(console.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('usage.request_counts_failed'));
  counts.add('one', { queries: 1 });
  await counts.flush();
  await counts.flush();
  expect(written.slice(1)).toEqual([['one', DECEMBER, { ...NONE, queries: 3, rateLimitedRequests: 1 }]]);
});

it('writes counts to the month they were made in, however late', async () => {
  const counts = create();
  counts.add('one', { queries: 2 });
  outcomes = ['failed'];
  await counts.flush();
  vi.setSystemTime(new Date('2027-01-01T00:00:01.000Z'));
  counts.add('one', { queries: 1 });
  // The caller read the database's clock, which had not reached midnight.
  counts.add('one', { refusedQueries: 1 }, new Date(DECEMBER));
  outcomes = ['failed', 'failed'];
  await counts.flush();
  await counts.flush();
  expect(written).toEqual([
    ['one', DECEMBER, { ...NONE, queries: 2, refusedQueries: 1 }],
    ['one', JANUARY, { ...NONE, queries: 1 }],
  ]);
});

it('does not write counts again when only the answer was lost', async () => {
  const counts = create();
  counts.add('one', { queries: 2 });
  outcomes = ['uncertain'];
  await counts.flush();
  await counts.flush();
  expect(written).toHaveLength(1);
  expect(console.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('"uncertain":1'));
});

it('settles the queries of one workspace, also while a write is under way', async () => {
  let answer: (outcome: 'written') => void = () => undefined;
  const slow = vi.fn(() => new Promise<'written'>((resolve) => (answer = resolve)));
  const counts = createRequestCounts({ write: slow, intervalMs: 60_000 });
  // Nothing counted, or nothing that uses up the limit: no write to wait for.
  counts.add('one', { refusedQueries: 1 });
  expect(await counts.settleQueries('one')).toBe(true);
  expect(slow).not.toHaveBeenCalled();
  counts.add('one', { queries: 1 });
  void counts.flush();
  await vi.waitFor(() => expect(slow).toHaveBeenCalledOnce());
  let settled = false;
  const settling = counts.settleQueries('one').then((done) => {
    settled = done;
  });
  expect(await counts.settleQueries('two')).toBe(true);
  expect(settled).toBe(false);
  answer('written');
  await settling;
  expect(settled).toBe(true);

  const failing = create();
  failing.add('one', { queries: 1 });
  outcomes = ['failed'];
  expect(await failing.settleQueries('one')).toBe(false);
  expect(await failing.settleQueries('one')).toBe(true);
});
