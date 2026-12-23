import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOutbox, outboxSchemaSql } from '@logbird/outbox';
import { startOutboxWorker } from '@logbird/outbox/bullmq';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './src/generated/client';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} (see README.md)`);
  return value;
}

const schema = 'logbird_outbox_example';
const table = `${schema}.logbird_outbox`;
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: required('DATABASE_URL') }, { schema }) });
const outbox = createOutbox({
  db,
  table,
  name: 'hotel-bookings',
  endpoint: required('LOGBIRD_ENDPOINT'),
  apiKey: required('LOGBIRD_INGEST_KEY'),
  defaults: { source: 'hotel-bookings', executor: { type: 'api', id: 'booking-api' } },
});

/** A real application puts these statements in its own migrations. */
async function createTables() {
  const [found] = await db.$queryRaw<{ ready: boolean }[]>`SELECT to_regclass(${table}) IS NOT NULL AS ready`;
  if (found?.ready) return;
  await db.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS ${schema}.booking (id text PRIMARY KEY, room text NOT NULL, status text NOT NULL)`);
  // Prisma sends one statement at a time.
  for (const statement of outboxSchemaSql(table).split(/;\n/)) if (statement.trim()) await db.$executeRawUnsafe(statement);
}

async function confirmBooking(id: string, room: string, cardAccepted: boolean) {
  await db.$transaction(async (tx) => {
    await tx.booking.create({ data: { id, room, status: 'confirmed' } });
    await outbox.enqueue(tx, {
      action: 'booking.confirmed',
      actor: { type: 'user', id: 'usr_lina', name: 'Lina Haddad' },
      tenant: { id: 'azure-hotels', name: 'Azure Hotels' },
      targets: [{ type: 'booking', id }],
      changes: [{ field: 'status', before: 'held', after: 'confirmed' }],
      context: { operationId: `confirm-${id}` },
    });
    if (!cardAccepted) throw new Error('card declined');
  });
}

async function report(moment: string) {
  const { status, pending, rejected } = await outbox.health();
  console.log(`${moment}: ${status}, ${pending.count} pending (${pending.neverAttempted} never sent), ${rejected.unresolved} rejected`);
  return pending.count;
}

try {
  await createTables();
  const run = randomUUID().slice(0, 8);
  await confirmBooking(`${run}-sea-view`, 'Sea view', true);
  await confirmBooking(`${run}-garden`, 'Garden', false).catch((error: Error) => console.log(`Garden booking rolled back: ${error.message}`));
  console.log(`Bookings stored: ${await db.booking.count({ where: { id: { startsWith: run } } })}`);
  await report('Before the worker starts');

  const url = new URL(required('REDIS_URL'));
  const worker = await startOutboxWorker(outbox, {
    connection: {
      host: url.hostname,
      port: Number(url.port || 6379),
      password: decodeURIComponent(url.password),
      db: Number(url.pathname.slice(1)),
      tls: url.protocol === 'rediss:' ? {} : undefined,
    },
    prefix: '{logbird-outbox-example}',
    onError: (error) => console.error('Outbox worker:', error.name),
  });
  worker.wake();
  const deadline = Date.now() + 20_000;
  while ((await outbox.health()).pending.count && Date.now() < deadline) await sleep(200);
  await worker.close();
  const undelivered = await report('After the drain');
  if (undelivered) process.exitCode = 1;

  const readKey = process.env.LOGBIRD_READ_KEY;
  if (readKey && !undelivered) {
    let after: string | undefined;
    do {
      const { next, ...result } = await outbox.reconcile({ readKey, after });
      console.log('Compared with Logbird:', result);
      if (result.missing.length || result.different.length) process.exitCode = 1;
      after = next ?? undefined;
    } while (after);
  }
} finally {
  await db.$disconnect();
}
