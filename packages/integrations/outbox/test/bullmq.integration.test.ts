import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { startOutboxWorker } from '../src/bullmq';
import { createOutbox, type DrainSummary } from '../src/index';
import { json, scratchSchema, scriptedIngest } from './fixture';

let db: Awaited<ReturnType<typeof scratchSchema>>;
let ingest: Awaited<ReturnType<typeof scriptedIngest>>;
const url = new URL(process.env.REDIS_URL ?? '');
const queueOptions = {
  connection: { host: url.hostname, port: Number(url.port), password: decodeURIComponent(url.password), db: Number(url.pathname.slice(1)) },
  prefix: `{logbird-outbox-test-${randomUUID()}}`,
};
beforeAll(async () => {
  db = await scratchSchema();
  ingest = await scriptedIngest();
}, 30_000);
afterAll(async () => {
  const queue = new Queue('logbird-outbox', queueOptions);
  // Only this file's own prefix.
  await queue.obliterate({ force: true });
  await queue.close();
  await ingest?.close();
  await db?.drop();
});

it('delivers on wake-up and on schedule, and survives losing its queue', async () => {
  const outbox = createOutbox({ db: db.pool, endpoint: ingest.endpoint, apiKey: 'fictional' });
  const errors: Error[] = [];
  const drains: DrainSummary[] = [];
  const state = async (id: string) => (await outbox.get(id))?.state;
  const delivered = (id: string, timeout: number) => vi.waitFor(async () => expect(await state(id)).toBe('delivered'), { timeout });

  // An hourly schedule: only the wake-up can deliver in time.
  let worker = await startOutboxWorker(outbox, { ...queueOptions, everyMs: 3_600_000, onError: (error) => errors.push(error) });
  await outbox.enqueueStandalone({ id: 'woken', action: 'booking.confirmed' });
  worker.wake();
  await delivered('woken', 5000);

  // Everything in Redis is lost while an event waits in Postgres.
  await worker.close();
  await outbox.enqueueStandalone({ id: 'waiting', action: 'booking.confirmed' });
  const queue = new Queue('logbird-outbox', queueOptions);
  await queue.obliterate({ force: true });
  await queue.close();
  worker = await startOutboxWorker(outbox, {
    ...queueOptions,
    everyMs: 200,
    onDrain: (summary) => drains.push(summary),
    onError: (error) => errors.push(error),
  });
  await delivered('waiting', 5000);

  // A failed delivery does not stop the schedule, and closing keeps the receipt of the request in progress.
  ingest.respond = (_request, response) => json(response, 502, {});
  await outbox.enqueueStandalone({ id: 'retried', action: 'booking.confirmed' });
  await vi.waitFor(() => expect(drains.some(({ failure }) => failure?.status === 502)).toBe(true), { timeout: 5000 });
  const before = ingest.requests.length;
  ingest.respond = ({ ids }, response) => void setTimeout(() => json(response, 202, { accepted: 1, ids, rejected: [], warnings: [] }), 300);
  await vi.waitFor(() => expect(ingest.requests.length).toBeGreaterThan(before), { timeout: 10_000 });
  await worker.close();
  expect(await state('retried')).toBe('delivered');
  expect(errors).toEqual([]);
}, 40_000);
