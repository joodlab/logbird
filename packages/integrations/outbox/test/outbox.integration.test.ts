import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { captureHealthSchema } from '@logbird/contracts';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createOutbox, type OutboxOptions, transactionAudit } from '../src/index';
import { accept, json, scratchSchema, scriptedIngest } from './fixture';

let db: Awaited<ReturnType<typeof scratchSchema>>;
let ingest: Awaited<ReturnType<typeof scriptedIngest>>;
beforeAll(async () => {
  db = await scratchSchema();
  ingest = await scriptedIngest();
}, 30_000);
afterAll(async () => {
  await ingest?.close();
  await db?.drop();
});
beforeEach(async () => {
  ingest.requests.length = 0;
  ingest.respond = accept;
  await db.pool.query('TRUNCATE logbird_outbox, booking');
});

const open = (options: Partial<OutboxOptions> = {}) =>
  createOutbox({ db: db.pool, endpoint: ingest.endpoint, apiKey: 'fictional', name: 'bookings', ...options });
const event = (id: string, extra = {}) => ({ id, action: 'booking.confirmed', targets: [{ type: 'booking', id }], ...extra });
/** Makes waiting events due and leases expired, in the order they would be, instead of sleeping. */
const elapse = () => db.pool.query(`UPDATE logbird_outbox SET available_at = available_at - interval '10 minutes' WHERE state = 'pending'`);
const age = (seconds: number) =>
  db.pool.query(
    `UPDATE logbird_outbox SET created_at = created_at - $1 * interval '1 second', available_at = available_at - $1 * interval '1 second',
     last_attempt_at = last_attempt_at - $1 * interval '1 second'`,
    [seconds],
  );
const states = async () => Object.fromEntries((await open().list()).map(({ id, state }) => [id, state]));

async function book(id: string, options: { fail?: boolean } = {}) {
  const outbox = open();
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO booking VALUES ($1, 'confirmed')`, [id]);
    await outbox.enqueue(client, event(id));
    if (options.fail) throw new Error('payment refused');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

it('stores the event if and only if the business transaction commits', async () => {
  await book('kept');
  await expect(book('undone', { fail: true })).rejects.toThrow('payment refused');
  expect((await db.pool.query('SELECT id FROM booking')).rows).toEqual([{ id: 'kept' }]);
  expect(await states()).toEqual({ kept: 'pending' });
});

it('gives events the request identity and the transaction that committed them', async () => {
  const outbox = open({ defaults: { source: 'booking-api', executor: { type: 'api', id: 'booking-api' } } });
  const identity = { operationId: 'op-1', requestId: 'req-1', actor: { type: 'user', id: 'usr_lina' }, tenant: { id: 'azure-hotels' } };
  const confirm = async (id: string, end: 'COMMIT' | 'ROLLBACK') => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('SELECT pg_current_xact_id()::text AS id');
      const audit = transactionAudit(outbox, client, identity);
      const elsewhere = { field: 'invoice', commit: { state: 'unknown' as const } };
      const change = { field: 'status', after: 'confirmed', record: { type: 'booking', id, version: 2 } };
      await audit('booking.confirmed', { id, changes: [change, elsewhere], context: { parentEventId: 'evt-parent' } });
      await audit('booking.noted', { id: `${id}-note`, actor: { type: 'system', id: 'importer' } });
      await client.query(end);
      return rows[0].id as string;
    } finally {
      client.release();
    }
  };
  const committed = await confirm('kept', 'COMMIT');
  const undone = await confirm('undone', 'ROLLBACK');

  expect(Object.keys(await states())).toEqual(['kept', 'kept-note']);
  const read = async (id: string) => JSON.parse((await outbox.get(id))?.body ?? 'null');
  expect(await read('kept')).toMatchObject({
    actor: { id: 'usr_lina' },
    tenant: { id: 'azure-hotels' },
    source: 'booking-api',
    executor: { id: 'booking-api' },
    context: { operationId: 'op-1', requestId: 'req-1', parentEventId: 'evt-parent' },
    changes: [
      { field: 'status', record: { type: 'booking', id: 'kept', version: 2 }, commit: { state: 'committed', id: committed } },
      { field: 'invoice', commit: { state: 'unknown' } },
    ],
  });
  const note = await read('kept-note');
  expect(note.actor).toEqual({ type: 'system', id: 'importer' });
  expect(note).not.toHaveProperty('changes');
  // The id is one Postgres itself can answer for.
  const status = async (id: string) => (await db.pool.query('SELECT pg_xact_status($1::xid8) AS status', [id])).rows[0].status;
  expect(await status(committed)).toBe('committed');
  expect(await status(undone)).toBe('aborted');
  expect(() => transactionAudit(outbox, db.pool)).toThrow(expect.objectContaining({ code: 'transaction_required' }));
});

it('refuses to enqueue outside a transaction', async () => {
  await expect(open().enqueue(db.pool, event('loose'))).rejects.toMatchObject({ code: 'transaction_required' });
  const client = await db.pool.connect();
  await expect(open().enqueue(client, event('loose'))).rejects.toMatchObject({ code: 'transaction_required' });
  client.release();
  expect(await open().enqueueStandalone(event('denied'))).toEqual(['denied']);
  expect(await states()).toEqual({ denied: 'pending' });
});

it('treats the same event as stored once and refuses other content for its id', async () => {
  const outbox = open();
  const first = event('one', { occurredAt: '2026-12-01T10:00:00.000Z' });
  expect(await outbox.enqueueStandalone(first, first)).toEqual(['one', 'one']);
  await outbox.enqueueStandalone(first);
  await expect(outbox.enqueueStandalone(event('two'), { ...first, action: 'booking.cancelled' })).rejects.toMatchObject({ code: 'id_conflict' });
  expect((await outbox.get('one'))?.body).toContain('booking.confirmed');
});

it('retries only the unsettled part of a partial 503, with the same ids and bytes', async () => {
  const outbox = open();
  await outbox.enqueueStandalone(event('a'), event('b', { metadata: { note: 'غرفة 🛏 \u0000 \ud800' } }), event('c'));
  const stored = (await outbox.get('b'))?.body;
  ingest.respond = (_request, response) =>
    json(
      response,
      503,
      {
        error: {
          code: 'ingest_pending',
          message: 'settling',
          details: {
            accepted: 1,
            ids: ['a'],
            rejected: [{ index: 2, code: 'invalid_event', reason: 'invalid_event: …' }],
            warnings: [],
            indices: [1],
            eventIds: ['b'],
          },
        },
      },
      { 'Retry-After': '60' },
    );
  expect(await outbox.drain()).toEqual({
    requests: 1,
    delivered: 1,
    rejected: 1,
    unsettled: 1,
    stopped: 'empty',
    failure: { code: 'ingest_pending', status: 503 },
  });
  expect(await states()).toEqual({ a: 'delivered', b: 'pending', c: 'rejected' });
  const waiting = await outbox.get('b');
  expect(Date.parse(waiting?.availableAt ?? '') - Date.now()).toBeGreaterThan(50_000);
  expect((await outbox.health()).pending).toMatchObject({ count: 1, awaitingReceipt: 1, neverAttempted: 0 });

  ingest.respond = accept;
  expect((await outbox.drain()).requests).toBe(0);
  await elapse();
  expect(await outbox.drain()).toMatchObject({ delivered: 1, stopped: 'empty' });
  expect(ingest.requests.map(({ ids }) => ids)).toEqual([['a', 'b', 'c'], ['b']]);
  for (const { bodies } of ingest.requests) expect(bodies.get('b')).toBe(stored);
  expect((await outbox.get('b'))?.body).toBe(stored);
});

it('sends an event again unchanged when its receipt was lost', async () => {
  const outbox = open();
  await outbox.enqueueStandalone(event('lost'));
  ingest.respond = (_request, _response, raw) => raw.socket.destroy();
  expect(await outbox.drain()).toMatchObject({ unsettled: 1, stopped: 'failure', failure: { code: 'ingest_request_failed', status: null } });
  expect(await states()).toEqual({ lost: 'pending' });
  ingest.respond = accept;
  await elapse();
  await outbox.drain();
  expect(await states()).toEqual({ lost: 'delivered' });
  expect(ingest.requests[0]?.bodies).toEqual(ingest.requests[1]?.bodies);
});

it('recovers events held by a process that was killed mid-request', async () => {
  const outbox = open();
  await outbox.enqueueStandalone(event('crash-1'), event('crash-2'));
  ingest.respond = () => undefined;
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('crash-child.ts', import.meta.url)), db.url, ingest.endpoint], {
    stdio: 'inherit',
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  await vi.waitFor(() => expect(ingest.requests).toHaveLength(1), { timeout: 20_000 });
  child.kill('SIGKILL');
  await exited;

  // The lease still protects the events: the process might only be slow.
  expect((await outbox.health()).pending).toMatchObject({ inFlight: 2, interrupted: 0 });
  expect((await outbox.drain()).requests).toBe(0);
  await elapse();
  expect((await outbox.health()).pending).toMatchObject({ inFlight: 0, interrupted: 2 });
  ingest.respond = accept;
  expect(await outbox.drain()).toMatchObject({ delivered: 2 });
  expect(ingest.requests[0]?.bodies).toEqual(ingest.requests[1]?.bodies);
}, 30_000);

it('keeps a receipt that arrives after its lease expired, and ignores a late failure', async () => {
  const outbox = open();
  await outbox.enqueueStandalone(event('slow'));
  let release = (_status: number) => undefined as void;
  ingest.respond = (request, response) => {
    release = (status) => (status === 202 ? accept(request, response, {} as never) : json(response, status, {}));
  };
  for (const [late, expected] of [
    [500, 'ingest_timeout'],
    [202, null],
  ] as const) {
    const draining = outbox.drain();
    await vi.waitFor(() => expect(ingest.requests.length).toBe(late === 500 ? 1 : 2));
    // Another drain took the event over after this lease expired.
    await db.pool.query(`UPDATE logbird_outbox SET lease_token = 'other', last_error = 'ingest_timeout'`);
    release(late);
    await draining;
    expect(await outbox.get('slow')).toMatchObject({ state: late === 500 ? 'pending' : 'delivered', lastError: expected });
    await elapse();
  }
});

it('gives each event to one of several concurrent drains', async () => {
  const outbox = open({ batchSize: 7 });
  await outbox.enqueueStandalone(...Array.from({ length: 100 }, (_, index) => event(`e${index}`)));
  const drains = await Promise.all(Array.from({ length: 4 }, () => outbox.drain()));
  expect(drains.reduce((sum, { delivered }) => sum + delivered, 0)).toBe(100);
  const sent = ingest.requests.flatMap(({ ids }) => ids);
  expect([sent.length, new Set(sent).size]).toEqual([100, 100]);
});

it('stops at the first refused request and reports it until it is fixed', async () => {
  const outbox = open({ batchSize: 2 });
  await outbox.enqueueStandalone(...['a', 'b', 'c', 'd'].map((id) => event(id)));
  ingest.respond = (_request, response) => json(response, 401, {});
  expect(await outbox.drain()).toMatchObject({ requests: 1, stopped: 'failure', failure: { code: 'ingest_http_error', status: 401 } });
  const health = await outbox.health();
  expect(captureHealthSchema.parse(health)).toEqual(health);
  expect(health).toMatchObject({
    source: 'bookings',
    status: 'critical',
    reasons: [{ code: 'delivery_refused', count: 2 }],
    pending: { count: 4, neverAttempted: 2, failures: [{ code: 'ingest_http_error', status: 401, count: 2 }] },
  });
  ingest.respond = accept;
  await elapse();
  expect(await outbox.drain()).toMatchObject({ delivered: 4 });
  expect(await outbox.health()).toMatchObject({ status: 'ok', reasons: [], pending: { count: 0, oldestAgeSeconds: null } });
});

it('finds a request size a proxy accepts', async () => {
  const outbox = open();
  await outbox.enqueueStandalone(...Array.from({ length: 10 }, (_, index) => event(`p${index}`)));
  ingest.respond = (request, response, raw) => (request.ids.length > 3 ? json(response, 413, {}) : accept(request, response, raw));
  expect(await outbox.drain()).toMatchObject({ delivered: 10, stopped: 'empty' });
});

it('stops one event from holding back the others when it fails every request', async () => {
  const outbox = open();
  await outbox.enqueueStandalone(event('a'), event('poison'), event('b'));
  ingest.respond = (request, response, raw) => (request.ids.includes('poison') ? json(response, 500, {}) : accept(request, response, raw));
  for (let round = 0; round < 6; round++) {
    await outbox.drain();
    await elapse();
  }
  expect(await states()).toEqual({ a: 'delivered', poison: 'pending', b: 'delivered' });
});

it('splits a backlog at the request byte limit', async () => {
  const outbox = open({ batchSize: 1000 });
  await outbox.enqueueStandalone(...Array.from({ length: 45 }, (_, index) => event(`big${index}`, { metadata: { text: 'x'.repeat(250_000) } })));
  expect(await outbox.drain()).toMatchObject({ requests: 3, delivered: 45 });
  for (const { bodies } of ingest.requests) expect([...bodies.values()].join(',').length).toBeLessThan(5 * 1024 * 1024 - 12);
}, 30_000);

it('recovers rejected events without losing the original', async () => {
  const outbox = open();
  ingest.respond = ({ ids }, response) =>
    json(response, 202, {
      accepted: 0,
      ids: [],
      rejected: ids.map((_, index) => ({ index, code: 'duplicate_id_conflict', reason: '…' })),
      warnings: [],
    });
  await outbox.enqueueStandalone(event('wrong'), event('again'), event('junk'));
  await outbox.drain();
  const original = await outbox.get('wrong');
  expect(original).toMatchObject({ state: 'rejected', rejectCode: 'duplicate_id_conflict' });
  expect(await outbox.health()).toMatchObject({
    status: 'critical',
    rejected: { unresolved: 3, codes: [{ code: 'duplicate_id_conflict', count: 3 }] },
  });

  ingest.respond = accept;
  const corrected = await outbox.correct('wrong', { action: 'booking.confirmed', metadata: { corrected: true } });
  expect(await outbox.requeue(['again', 'wrong', 'unknown'])).toEqual(['again']);
  expect(await outbox.dismiss(['junk', 'again'], 'test data')).toEqual(['junk']);
  await expect(outbox.correct('wrong', event('second'))).rejects.toMatchObject({ code: 'not_correctable' });
  expect(await outbox.get('second')).toBeNull();
  await outbox.drain();

  expect(await outbox.get('wrong')).toMatchObject({ state: 'rejected', correctedBy: corrected, body: original?.body });
  expect(JSON.parse((await outbox.get(corrected))?.body ?? '')).toMatchObject({ id: corrected, context: { parentEventId: 'wrong' } });
  expect(await states()).toEqual({ wrong: 'rejected', again: 'delivered', junk: 'rejected', [corrected]: 'delivered' });
  expect(await outbox.health()).toMatchObject({ status: 'ok', rejected: { unresolved: 0 } });
});

it('tells an empty outbox, a stopped drain and an outage apart', async () => {
  const outbox = open();
  expect(await outbox.health()).toMatchObject({ status: 'no_data', delivered: { lastAt: null } });
  await outbox.enqueueStandalone(event('old'));
  await age(600);
  const stalled = await outbox.health();
  expect(stalled.reasons.map(({ code }) => code)).toEqual(['drain_stalled', 'backlog_delayed']);
  expect(stalled.pending.oldestAgeSeconds).toBeGreaterThanOrEqual(600);
  ingest.respond = (_request, response) => json(response, 502, {});
  await outbox.drain();
  expect(await outbox.health()).toMatchObject({ status: 'warning', reasons: [{ code: 'backlog_delayed' }] });
});

it('prunes only old receipts', async () => {
  const outbox = open();
  await outbox.enqueueStandalone(event('sent'));
  await outbox.drain();
  await outbox.enqueueStandalone(event('waiting'));
  expect(await outbox.prune({ deliveredBefore: new Date(Date.now() - 60_000) })).toBe(0);
  expect(await outbox.prune({ deliveredBefore: new Date(Date.now() + 60_000) })).toBe(1);
  expect(await states()).toEqual({ waiting: 'pending' });
});

it('pages through events by position', async () => {
  const outbox = open();
  await outbox.enqueueStandalone(event('a'), event('b'), event('c'));
  const first = await outbox.list({ limit: 2, state: 'pending' });
  const rest = await outbox.list({ limit: 2, after: first.at(-1)?.seq });
  expect([...first, ...rest].map(({ id }) => id)).toEqual(['a', 'b', 'c']);
  expect(first[0]).not.toHaveProperty('body');
});
