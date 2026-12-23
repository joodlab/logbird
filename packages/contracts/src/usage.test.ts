import { expect, it } from 'vitest';
import { usageQuerySchema, workspaceUsageSchema } from './usage';

const none = { limit: null, remaining: null, source: 'none' };
const usage = {
  workspaceId: 'ws',
  period: { month: '2026-12', from: '2026-12-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z' },
  meteredSince: null,
  events: { value: null, basis: 'unknown' },
  unsettledEvents: 0,
  queries: { value: 3, basis: 'at_least' },
  storage: { value: 0, basis: 'estimated' },
  refused: {
    events: { value: 0, basis: 'at_least' },
    queries: { value: 0, basis: 'at_least' },
    rateLimitedRequests: { value: 0, basis: 'at_least' },
  },
  limits: { events: none, queries: none, resetsAt: '2027-01-01T00:00:00.000Z' },
  rateLimits: { ingest: 1, read: 1, viewerRead: 1 },
  projects: [],
};

it('never lets an unknown figure pass for a number, or a number for unknown', () => {
  expect(workspaceUsageSchema.safeParse(usage).success).toBe(true);
  for (const events of [
    { value: 0, basis: 'unknown' },
    { value: null, basis: 'measured' },
    { value: -1, basis: 'measured' },
  ])
    expect(workspaceUsageSchema.safeParse({ ...usage, events }).success, JSON.stringify(events)).toBe(false);
});

it('takes a calendar month', () => {
  for (const month of ['2026-01', '2026-12', undefined]) expect(usageQuerySchema.safeParse({ month }).success).toBe(true);
  for (const month of ['2026-00', '2026-13', '2026-1', '2026-12-01', '']) expect(usageQuerySchema.safeParse({ month }).success, month).toBe(false);
});
