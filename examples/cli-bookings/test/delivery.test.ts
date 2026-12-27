import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EventInput } from '@logbird/sdk';
import pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

/**
 * The other half of `logbird coverage`: what the running application sends. It needs a PostgreSQL server where it may
 * create a database of its own, and drops that database at the end. A local server stands in for Logbird, so this shows
 * what leaves the application and not that a Logbird project stored it.
 */
const connection = process.env.LOGBIRD_EXAMPLE_DATABASE_URL;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const received: EventInput[] = [];
const logbird = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    const { events } = JSON.parse(body) as { events: EventInput[] };
    received.push(...events);
    response.writeHead(202, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ accepted: events.length, ids: events.map((event) => event.id), rejected: [], warnings: [] }));
  });
});
const database = `logbird_example_${randomUUID().replaceAll('-', '')}`;
let admin: pg.Client | undefined;
let url = '';

beforeAll(async () => {
  if (!connection) return;
  admin = new pg.Client({ connectionString: connection });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${database}"`);
  const target = new URL(connection);
  target.pathname = `/${database}`;
  url = target.href;
  const prisma = join(dirname(createRequire(import.meta.url).resolve('prisma/package.json')), 'build', 'index.js');
  execFileSync(process.execPath, [prisma, 'db', 'push', '--schema', join(root, 'prisma', 'schema.prisma'), '--url', url], {
    cwd: root,
    stdio: 'pipe',
  });
  await new Promise<void>((resolve) => logbird.listen(0, '127.0.0.1', resolve));
  vi.stubEnv('LOGBIRD_ENDPOINT', `http://127.0.0.1:${(logbird.address() as AddressInfo).port}`);
  vi.stubEnv('LOGBIRD_INGEST_KEY', 'not-a-real-key');
}, 60_000);
afterAll(async () => {
  logbird.close();
  if (!admin) return;
  await admin.query(`DROP DATABASE IF EXISTS "${database}"`);
  await admin.end();
});

it.skipIf(!connection)(
  'sends what the inventory says the code records',
  async () => {
    const [{ createDb }, { createApp }, { syncGuest }, { client }] = await Promise.all([
      import('../src/db'),
      import('../src/app'),
      import('../src/worker'),
      import('../src/logbird/client'),
    ]);
    const db = createDb(url);
    let guestId = '';
    try {
      const guest = await db.guest.create({ data: { email: 'mona@example.com' } });
      guestId = guest.id;
      const app = createApp(db);
      const send = (method: string, path: string, body?: unknown) =>
        app.request(path, { method, headers: { 'x-demo-user': 'lina', 'content-type': 'application/json' }, body: JSON.stringify(body) });

      expect((await app.request('/api/bookings', { method: 'POST' })).status).toBe(401);
      const created = await send('POST', '/api/bookings', { guestId: guest.id, nights: [{ date: '2027-01-02', rate: 120 }] });
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };
      expect((await send('POST', `/api/bookings/${id}/cancel`)).status).toBe(204);
      expect((await send('PUT', `/api/bookings/${id}/notes`, { notes: 'Allergic to feathers' })).status).toBe(204);
      await syncGuest(db, { id: 'job_1', name: 'sync', queueName: 'guest-sync', attemptsMade: 0, data: { guestId: guest.id, tier: 'gold' } });
      await client.shutdown();
    } finally {
      await db.$disconnect();
    }

    expect(received.map((event) => [event.action, event.actor?.id, event.executor?.type])).toEqual([
      ['guest.created', '@logbird/example-cli-bookings', undefined],
      ['booking.created', 'lina', 'api'],
      ['booking.nights_reserved', 'lina', 'api'],
      ['booking.updated', 'lina', 'api'],
      ['booking.cancelled', 'lina', 'api'],
      // The accepted gap: the row change arrives, without the person who made it.
      ['booking.updated', '@logbird/example-cli-bookings', undefined],
      ['guest.updated', 'scheduler', 'worker'],
      ['guest.tier_synced', 'scheduler', 'worker'],
    ]);
    expect(received.find((event) => event.action === 'guest.updated')?.changes).toEqual([
      // The Prisma extension states which record changed and that the write committed.
      { field: 'tier', after: 'gold', record: { type: 'Guest', id: guestId }, commit: { state: 'committed' } },
    ]);
    // Personal fields stay out, also when they are the only thing that changed.
    expect(JSON.stringify(received)).not.toMatch(/mona@example\.com|feathers/);
  },
  60_000,
);
