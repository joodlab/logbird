import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { startOutboxWorker } from '@logbird/outbox/bullmq';
import { Logbird } from '@logbird/sdk';
import { createAudit } from '@logbird/sdk/integration';
import { openHotel } from './hotel';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} (see README.md)`);
  return value;
}

const endpoint = required('LOGBIRD_ENDPOINT');
const apiKey = required('LOGBIRD_INGEST_KEY');
const logbird = new Logbird({ endpoint, apiKey, onError: ({ code }) => console.error('Automatic capture:', code) });
const hotel = openHotel({ databaseUrl: required('DATABASE_URL'), schema: 'logbird_outbox_demo', logbird, endpoint, apiKey });
const { db, outbox } = hotel;

/** Stands in for a framework adapter, which makes one `audit` function for each authenticated request. */
const request = () =>
  createAudit(
    {
      client: logbird,
      actor: () => ({ type: 'user', id: 'usr_lina', name: 'Lina Haddad' }),
      tenant: () => ({ id: 'azure-hotels', name: 'Azure Hotels' }),
    },
    undefined,
    new Request('http://hotel.example/bookings', { method: 'POST' }),
  );

async function confirm(id: string, chargeCard: () => Promise<void>) {
  const audit = await request();
  const confirmed = await hotel.confirmBooking(audit, id, chargeCard);
  console.log(`${id.slice(9)}: ${confirmed ? 'confirmed' : 'nothing to confirm'}`);
}

async function report(moment: string) {
  const { status, pending, rejected } = await outbox.health();
  console.log(`${moment}: ${status}, ${pending.count} pending (${pending.neverAttempted} never sent), ${rejected.unresolved} rejected`);
  return pending.count;
}

try {
  await hotel.createTables();
  const run = randomUUID().slice(0, 8);
  const [sea, garden] = [`${run}-sea-view`, `${run}-garden`];
  await db.room.createMany({ data: [{ id: sea }, { id: garden }] });
  await db.booking.createMany({
    data: [
      { id: sea, roomId: sea },
      { id: garden, roomId: garden },
    ],
  });

  const paid = async () => undefined;
  await confirm(sea, paid);
  await confirm(sea, paid);
  await confirm(garden, async () => {
    throw new Error('card declined');
  }).catch((error: Error) => console.log(`garden: rolled back, ${error.message}`));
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
  // Sends the automatic events that are still in memory. If Logbird is down they are lost here, unlike the outbox's.
  await logbird.shutdown().catch(() => undefined);
  await hotel.close();
}
