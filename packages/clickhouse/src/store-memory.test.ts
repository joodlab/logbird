import { QueryError } from '@logbird/contracts';
import { expect, it, vi } from 'vitest';
import { type ClickHouseClient, isStoreMemoryPressure, StoreOverloadedError } from './client';
import { read } from './queries';

/** The shape @clickhouse/client gives a server error: message, numeric code as text, and the error type. */
const clickhouseError = (message: string, code = '241', type = 'MEMORY_LIMIT_EXCEEDED') => Object.assign(new Error(message), { code, type });

// The first message is the one recorded on the shared store on 2026-11-23 (#353) with its overcommit decision from
// #353's sizing comment; the others follow ClickHouse's MemoryTracker wording for 26.x and for older releases.
const SERVER_WIDE = [
  '(total) memory limit exceeded: would use 1.79 GiB (attempt to allocate chunk of 4219172 bytes), current RSS: 1.71 GiB, maximum: 1.79 GiB. OvercommitTracker decision: Query was selected to stop by OvercommitTracker: While executing AggregatingTransform.',
  '(total) memory limit exceeded: would use 1.79 GiB (attempt to allocate chunk of 4219172 bytes), current RSS: 1.71 GiB, maximum: 1.79 GiB. OvercommitTracker decision: Memory overcommit has not freed enough memory.',
  'Memory limit (total) exceeded: would use 1.79 GiB (attempt to allocate chunk of 4219172 bytes), maximum: 1.79 GiB. OvercommitTracker decision: Query was selected to stop by OvercommitTracker.',
  'User memory limit exceeded: would use 1.02 GiB (attempt to allocate chunk of 4219172 bytes), current RSS: 1.20 GiB, maximum: 1.00 GiB. OvercommitTracker decision: Query was selected to stop by OvercommitTracker.',
  'Memory limit (for user) exceeded: would use 1.02 GiB (attempt to allocate chunk of 4219172 bytes), maximum: 1.00 GiB.',
  'Query memory limit exceeded: would use 130.00 MiB (attempt to allocate chunk of 4219172 bytes), current RSS: 1.20 GiB, maximum: 128.00 MiB. OvercommitTracker decision: Query was selected to stop by OvercommitTracker.',
];
const PER_QUERY = [
  "Query memory limit exceeded: would use 130.00 MiB (attempt to allocate chunk of 4219172 bytes), current RSS: 1.20 GiB, maximum: 128.00 MiB. OvercommitTracker decision: Memory overcommit isn't used. OvercommitTracker isn't set.: While executing AggregatingTransform.",
  'Memory limit (for query) exceeded: would use 130.00 MiB (attempt to allocate chunk of 4219172 bytes), maximum: 128.00 MiB.',
  // No detail at all: the caller's budget, as before.
  'MEMORY_LIMIT_EXCEEDED',
];

it.each(SERVER_WIDE)('classifies a server-wide memory failure as store pressure: %s', (message) => {
  expect(isStoreMemoryPressure(clickhouseError(message))).toBe(true);
  // The driver's type alone is enough when the code is missing, and so is the code alone.
  expect(isStoreMemoryPressure(Object.assign(new Error(message), { type: 'MEMORY_LIMIT_EXCEEDED' }))).toBe(true);
  expect(isStoreMemoryPressure(Object.assign(new Error(message), { code: 241 }))).toBe(true);
  expect(isStoreMemoryPressure(new Error('Read failed', { cause: clickhouseError(message) }))).toBe(true);
});

it.each(PER_QUERY)('leaves the per-query memory limit to the caller: %s', (message) => {
  expect(isStoreMemoryPressure(clickhouseError(message))).toBe(false);
});

it('treats an operating-system allocation failure as store pressure', () => {
  expect(isStoreMemoryPressure(clickhouseError('Cannot allocate memory', '173', 'CANNOT_ALLOCATE_MEMORY'))).toBe(true);
  expect(isStoreMemoryPressure(new Error('Code: 173. DB::Exception: Allocator: Cannot mmap 64.00 MiB. (CANNOT_ALLOCATE_MEMORY)'))).toBe(true);
});

it('never matches memory wording that another kind of error merely quotes', () => {
  const quoted = "Syntax error: failed at position 31 ('(total) memory limit exceeded'): selected to stop by OvercommitTracker";
  expect(isStoreMemoryPressure(clickhouseError(quoted, '62', 'SYNTAX_ERROR'))).toBe(false);
  expect(isStoreMemoryPressure(new Error(quoted))).toBe(false);
  expect(isStoreMemoryPressure(clickhouseError('Timeout exceeded: elapsed 10.2 seconds', '159', 'TIMEOUT_EXCEEDED'))).toBe(false);
  for (const value of [null, undefined, 'MEMORY_LIMIT_EXCEEDED (total) memory limit exceeded', {}]) expect(isStoreMemoryPressure(value)).toBe(false);
});

const failing = (error: unknown) => ({ query: vi.fn(async () => Promise.reject(error)) }) as unknown as ClickHouseClient;

it.each(SERVER_WIDE)('read() reports server-wide memory pressure as StoreOverloadedError, keeping the cause: %s', async (message) => {
  const cause = clickhouseError(message);
  const thrown = await read(failing(cause), 'SELECT 1', {}).catch((error: unknown) => error);
  expect(thrown).toBeInstanceOf(StoreOverloadedError);
  expect(thrown).not.toBeInstanceOf(QueryError);
  expect(thrown).toMatchObject({ code: 'store_overloaded', retryAfter: 30, cause });
  // The public sentence never repeats ClickHouse's figures.
  expect((thrown as Error).message).toBe('The event store is temporarily out of memory. Retry in about 30 seconds.');
});

it.each(PER_QUERY)('read() keeps the per-query limit an invalid_query limit: %s', async (message) => {
  const thrown = await read(failing(clickhouseError(message)), 'SELECT 1', {}).catch((error: unknown) => error);
  expect(thrown).toBeInstanceOf(QueryError);
  expect((thrown as QueryError).details).toMatchObject({ reason: 'limit', hint: 'Narrow the time range or filter' });
});

it('read() keeps the other resource limits unchanged', async () => {
  for (const [code, type] of [
    ['159', 'TIMEOUT_EXCEEDED'],
    ['158', 'TOO_MANY_ROWS'],
    ['307', 'TOO_MANY_BYTES'],
  ] as const) {
    const thrown = await read(failing(clickhouseError('Limit exceeded', code, type)), 'SELECT 1', {}).catch((error: unknown) => error);
    expect((thrown as QueryError).details).toMatchObject({ reason: 'limit' });
  }
});
