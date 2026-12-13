import { type ClickHouseClient, read } from '@logbird/clickhouse';
import { apiErrorSchema } from '@logbird/contracts';
import { expect, it } from 'vitest';
import { app } from './app';

app.get('/_test/budget', () => {
  throw Object.assign(new Error('Timeout exceeded'), { code: '159' });
});
app.get('/_test/query', () => {
  throw new Error('Invalid cursor');
});
app.get('/_test/delete', () => {
  throw Object.assign(new Error('Delete left visible rows in events after 3 attempts.'), { code: 'LOGBIRD_DELETE_INCOMPLETE', table: 'events' });
});
app.get('/_test/delete-unverified', () => {
  throw Object.assign(new Error('Could not verify the delete in events (attempt 1). Retry the operation.', { cause: new Error('Timeout') }), {
    code: 'LOGBIRD_DELETE_UNVERIFIED',
    table: 'events',
  });
});
app.get('/_test/internal', () => {
  throw new Error('Internal processor error with private details');
});
it('reports storage budget exhaustion as 503 and malformed cursors as 422', async () => {
  const unavailable = await app.request('/_test/budget');
  expect(unavailable.status).toBe(503);
  expect(apiErrorSchema.parse(await unavailable.json()).error.code).toBe('query_unavailable');
  const invalid = await app.request('/_test/query');
  expect(invalid.status).toBe(422);
  expect(apiErrorSchema.parse(await invalid.json()).error.code).toBe('invalid_query');
});
it('does not expose arbitrary internal errors as query validation failures', async () => {
  const result = await app.request('/_test/internal');
  expect(result.status).toBe(500);
  expect(JSON.stringify(await result.json())).not.toContain('private details');
});
it.each(['/_test/delete', '/_test/delete-unverified'])(
  'reports a failed verified delete (%s) as a retryable 503 without range advice',
  async (path) => {
    const result = await app.request(path);
    expect(result.status).toBe(503);
    expect(result.headers.get('Retry-After')).toBe('5');
    const body = apiErrorSchema.parse(await result.json());
    expect(body.error.code).toBe('query_unavailable');
    expect(body.error.message).not.toMatch(/time range/);
  },
);

// Messages as @clickhouse/client reports them: code 241 and type MEMORY_LIMIT_EXCEEDED for every memory refusal.
const memory = (message: string) => Object.assign(new Error(message), { code: '241', type: 'MEMORY_LIMIT_EXCEEDED' });
const TOTAL_MEMORY =
  '(total) memory limit exceeded: would use 1.79 GiB (attempt to allocate chunk of 4219172 bytes), current RSS: 1.71 GiB, maximum: 1.79 GiB. OvercommitTracker decision: Query was selected to stop by OvercommitTracker: While executing AggregatingTransform.';
const QUERY_MEMORY =
  "Query memory limit exceeded: would use 130.00 MiB (attempt to allocate chunk of 4219172 bytes), current RSS: 1.20 GiB, maximum: 128.00 MiB. OvercommitTracker decision: Memory overcommit isn't used. OvercommitTracker isn't set.";
const failingStore = (message: string) => ({ query: () => Promise.reject(memory(message)) }) as unknown as ClickHouseClient;
app.get('/_test/memory-total-read', () => read(failingStore(TOTAL_MEMORY), 'SELECT 1', {}).then(() => new Response()));
app.get('/_test/memory-total-raw', () => {
  throw memory(TOTAL_MEMORY);
});
app.get('/_test/memory-total-wrapped', () => {
  throw new Error('Storage read failed', { cause: memory(TOTAL_MEMORY) });
});
app.get('/_test/memory-query-read', () => read(failingStore(QUERY_MEMORY), 'SELECT 1', {}).then(() => new Response()));
it.each(['/_test/memory-total-read', '/_test/memory-total-raw', '/_test/memory-total-wrapped'])(
  'reports ClickHouse running out of memory (%s) as a retryable 503 store_overloaded (#353)',
  async (path) => {
    const result = await app.request(path);
    expect(result.status).toBe(503);
    expect(result.headers.get('Retry-After')).toBe('30');
    const body = apiErrorSchema.parse(await result.json());
    expect(body.error).toEqual({ code: 'store_overloaded', message: 'The event store is temporarily out of memory. Retry in about 30 seconds.' });
    // Nothing from ClickHouse's own message (sizes, transforms) reaches the caller.
    expect(JSON.stringify(body)).not.toMatch(/GiB|OvercommitTracker|AggregatingTransform/);
  },
);
it('keeps a query that exceeds its own memory limit a 422 invalid_query limit', async () => {
  const result = await app.request('/_test/memory-query-read');
  expect(result.status).toBe(422);
  expect(result.headers.get('Retry-After')).toBeNull();
  const body = apiErrorSchema.parse(await result.json());
  expect(body.error.code).toBe('invalid_query');
  expect(body.error.details).toMatchObject({ reason: 'limit', hint: 'Narrow the time range or filter' });
});
