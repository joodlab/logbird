import { createOutbox, outboxSchemaSql, transactionAudit } from '@logbird/outbox';
import { createOutboxWaker, startOutboxWorker } from '@logbird/outbox/bullmq';
import { Logbird } from '@logbird/sdk';
import { type Audit, type AuditCarrier, jobAudit, summarizeError } from '@logbird/sdk/integration';
import { readAuditTrail, trailQuery } from '@logbird/sdk/read';
import { type Job, Queue, Worker } from 'bullmq';
import pg from 'pg';
import { type Booking, bookingChanges, captureOptions, reportError } from './audit';
import type { Session } from './sessions';

export interface HotelOptions {
  databaseUrl: string;
  redisUrl: string;
  endpoint: string;
  ingestKey: string;
  readKey?: string;
  /** Postgres schema and Redis prefix of this example. */
  schema?: string;
  /** Sends the confirmation. Called again when it throws. */
  sendMail?: (to: string, booking: Booking, attempt: number) => Promise<void>;
}
interface ConfirmationJob {
  bookingId: string;
  tenantId: string;
  carrier: AuditCarrier;
}
export type Confirmation = { status: 'confirmed' | 'unchanged'; booking: Booking } | { status: 'not_found' };

const COLUMNS = `id, tenant_id AS "tenantId", room, status, guest_email AS "guestEmail", guest_note AS "guestNote",
  notified_at AS "notifiedAt", revision`;

/** A fictional mail provider whose first answer always times out, so the demo shows a retry. */
async function demoMail(to: string, booking: Booking, attempt: number) {
  if (attempt === 1) throw Object.assign(new Error(`No answer while writing to ${to}`), { code: 'MAIL_TIMEOUT' });
  console.log(`Confirmation of ${booking.id} sent`);
}

export type Hotel = ReturnType<typeof openHotel>;

export function openHotel(options: HotelOptions) {
  const { databaseUrl, redisUrl, endpoint, ingestKey, readKey, schema = 'logbird_booking_demo', sendMail = demoMail } = options;
  const db = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  db.on('error', (error) => console.error('Postgres:', error.name));
  // In memory: for what changed nothing, such as a refused request or a failed attempt.
  const logbird = new Logbird({ endpoint, apiKey: ingestKey, defaults: { source: 'hotel' }, onError: reportError });
  // In the transaction: for every change.
  const outbox = createOutbox({
    db,
    endpoint,
    apiKey: ingestKey,
    defaults: { source: 'hotel', executor: { type: 'api', id: 'booking-api' } },
  });
  const queueOptions = { connection: { url: redisUrl }, prefix: `{${schema}}`, onError: (error: Error) => console.error('Queue:', error.name) };
  const waker = createOutboxWaker(queueOptions);
  const mailQueue = new Queue<ConfirmationJob>('confirmations', queueOptions);
  mailQueue.on('error', queueOptions.onError);
  const stopWorkers: (() => Promise<unknown>)[] = [];
  let closed: Promise<void> | undefined;

  async function transaction<T>(run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await db.connect();
    let failure: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch((broken: Error) => {
        failure = broken;
      });
      throw error;
    } finally {
      // A connection that could not roll back must not return to the pool.
      client.release(failure);
    }
  }

  /** Every query names the tenant. An id alone is not permission. */
  async function find(client: pg.Pool | pg.PoolClient, tenantId: string, id: string, lock = ''): Promise<Booking | undefined> {
    return (await client.query<Booking>(`SELECT ${COLUMNS} FROM booking WHERE tenant_id = $1 AND id = $2 ${lock}`, [tenantId, id])).rows[0];
  }

  async function confirm(audit: Audit, session: Session, id: string, guestNote?: string): Promise<Confirmation> {
    const carrier = await audit.carrier();
    const result = await transaction(async (client) => {
      const before = await find(client, session.tenant.id, id, 'FOR UPDATE');
      if (!before) return { status: 'not_found' as const };
      // The caller retried after losing our answer. Nothing changes, so nothing is recorded.
      if (before.status === 'confirmed') return { status: 'unchanged' as const, booking: before };
      const { rows } = await client.query<Booking>(
        `UPDATE booking SET status = 'confirmed', guest_note = coalesce($3, guest_note), revision = revision + 1
         WHERE tenant_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
        [session.tenant.id, id, guestNote ?? null],
      );
      const booking = rows[0] as Booking;
      const eventId = await transactionAudit(
        outbox,
        client,
        carrier,
      )('booking.confirmed', { targets: [{ type: 'booking', id }], changes: bookingChanges(before, booking) });
      return { status: 'confirmed' as const, booking, eventId };
    });

    if (result.status === 'not_found') {
      // Also the answer for another tenant's booking. The event belongs to the caller's tenant.
      audit('booking.confirm_refused', { outcome: 'denied', targets: [{ type: 'booking', id }], metadata: { reason: 'not_found' } });
      return result;
    }
    // The transaction has committed: only now may another process act on it.
    waker.wake();
    if (!result.booking.notifiedAt) {
      // Also on a retried request, in case the first one stopped right here. The job id keeps it to one job.
      const parentEventId = 'eventId' in result ? result.eventId : undefined;
      const job = { bookingId: id, tenantId: session.tenant.id, carrier: { ...carrier, parentEventId } };
      await mailQueue.add('confirmation', job, { jobId: `confirmation-${id}`, attempts: 5, backoff: { type: 'exponential', delay: 200 } });
    }
    return { status: result.status, booking: result.booking };
  }

  /** Runs once per attempt. Every attempt has the operation of the request, and its own number. */
  async function sendConfirmation(job: Job<ConfirmationJob>) {
    const { bookingId, tenantId, carrier } = job.data;
    const targets = [{ type: 'booking', id: bookingId }];
    const booking = await find(db, tenantId, bookingId);
    if (!booking || booking.notifiedAt) return;
    const attempt = job.attemptsMade + 1;
    try {
      await sendMail(booking.guestEmail, booking, attempt);
    } catch (error) {
      const audit = jobAudit({ client: logbird, job, carrier, executor: { id: 'mailer' }, onError: reportError });
      // The error's name and code, not its message: that one can hold the guest's address.
      audit('booking.confirmation_failed', { outcome: 'failure', targets, metadata: { error: summarizeError(error) } });
      throw error;
    }
    // A crash before this commits sends the mail again. It never records a mail that was not sent.
    await transaction(async (client) => {
      const before = await find(client, tenantId, bookingId, 'FOR UPDATE');
      if (!before || before.notifiedAt) return;
      const { rows } = await client.query<Booking>(
        `UPDATE booking SET notified_at = now(), revision = revision + 1 WHERE tenant_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
        [tenantId, bookingId],
      );
      const executor = { type: 'worker', id: 'mailer', jobId: job.id, attempt };
      await transactionAudit(outbox, client, { ...carrier, executor })('booking.confirmation_sent', {
        targets,
        changes: bookingChanges(before, rows[0] as Booking),
      });
    });
    waker.wake();
  }

  async function shutdown() {
    await Promise.all(stopWorkers.map((stop) => stop()));
    await logbird.shutdown().catch(reportError);
    await Promise.all([mailQueue.close(), waker.close()]);
    await db.end();
  }

  return {
    capture: captureOptions(logbird),
    logbird,
    outbox,
    confirm,
    list: async (session: Session) =>
      (await db.query<Booking>(`SELECT ${COLUMNS} FROM booking WHERE tenant_id = $1 ORDER BY id`, [session.tenant.id])).rows,

    /** One booking's history. The tenant comes from the session, so another tenant's id finds nothing. */
    history(session: Session, id: string, cursor?: string) {
      if (!readKey) throw new Error('Set LOGBIRD_READ_KEY');
      const range = { from: new Date(Date.now() - 30 * 86_400_000) };
      return readAuditTrail({ endpoint, readKey }, { ...trailQuery({ tenant: session.tenant.id, target: { type: 'booking', id }, range }), cursor });
    },

    /** Delivers the outbox and sends confirmations. Run it in one long-lived process, not in a request handler. */
    async startWorkers() {
      const delivery = await startOutboxWorker(outbox, queueOptions);
      const mailer = new Worker<ConfirmationJob>('confirmations', sendConfirmation, queueOptions);
      mailer.on('error', queueOptions.onError);
      stopWorkers.push(
        () => mailer.close(),
        () => delivery.close(),
      );
    },

    /** Creates the tables and four fictional bookings. A real application uses its own migrations. */
    async setup() {
      const { rows } = await db.query('SELECT to_regclass($1) IS NOT NULL AS ready', [`${schema}.logbird_outbox`]);
      if (!rows[0].ready) {
        await db.query(`BEGIN; CREATE SCHEMA IF NOT EXISTS ${schema}; ${outboxSchemaSql()}
          CREATE TABLE booking (id text PRIMARY KEY, tenant_id text NOT NULL, room text NOT NULL, status text NOT NULL DEFAULT 'held',
            guest_email text NOT NULL, guest_note text, notified_at timestamptz, revision integer NOT NULL DEFAULT 1); COMMIT`);
      }
      await db.query(`INSERT INTO booking (id, tenant_id, room, guest_email) VALUES
        ('bkg_101', 'azure-hotels', 'Sea view', 'mona@example.test'), ('bkg_102', 'azure-hotels', 'Garden', 'sami@example.test'),
        ('bkg_201', 'cedar-inn', 'Loft', 'rana@example.test'), ('bkg_202', 'cedar-inn', 'Attic', 'karim@example.test')
        ON CONFLICT DO NOTHING`);
    },

    /** Stops the workers, sends the events still in memory, then closes the connections. */
    close: () => (closed ??= shutdown()),
  };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} (see examples/booking-service/README.md)`);
  return value;
}

export const hotelFromEnv = () =>
  openHotel({
    databaseUrl: required('DATABASE_URL'),
    redisUrl: required('REDIS_URL'),
    endpoint: required('LOGBIRD_ENDPOINT'),
    ingestKey: required('LOGBIRD_INGEST_KEY'),
    readKey: process.env.LOGBIRD_READ_KEY,
  });
