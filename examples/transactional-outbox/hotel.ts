import { createOutbox, outboxSchemaSql, transactionAudit } from '@logbird/outbox';
import { logbirdPrisma, withPrismaAudit } from '@logbird/prisma';
import type { Logbird } from '@logbird/sdk';
import type { Audit } from '@logbird/sdk/integration';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './src/generated/client';

export interface HotelOptions {
  databaseUrl: string;
  schema: string;
  /** Sends what the Prisma adapter captures. */
  logbird: Pick<Logbird, 'track'>;
  endpoint: string;
  apiKey: string;
}

export function openHotel({ databaseUrl, schema, logbird, endpoint, apiKey }: HotelOptions) {
  const base = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }, { schema }) });
  const table = `${schema}.logbird_outbox`;
  const outbox = createOutbox({
    db: base,
    table,
    name: 'hotel-bookings',
    endpoint,
    apiKey,
    defaults: { source: 'hotel-bookings', executor: { type: 'api', id: 'booking-api' } },
  });
  const db = base.$extends(
    logbirdPrisma({
      client: logbird,
      readBefore: true,
      models: {
        // Explicit: confirmBooking stores its event in the outbox. Capturing it here too would record it twice.
        Booking: { capture: 'skip' },
        // Automatic: sent from memory after the commit, so a crash at that moment can lose it.
        Room: { capture: 'full', version: 'revision', fields: { include: ['state'] } },
      },
    }),
  );

  return {
    db,
    outbox,

    /** Confirms a held booking and reserves its room, or does neither. False when it is not held, as for a repeated request. */
    async confirmBooking(audit: Audit, id: string, chargeCard: () => Promise<void>): Promise<boolean> {
      const carrier = await audit.carrier();
      return withPrismaAudit(audit, () =>
        db.$transaction(async (tx) => {
          const [booking] = await tx.booking.updateManyAndReturn({
            where: { id, status: 'held' },
            data: { status: 'confirmed', revision: { increment: 1 } },
          });
          if (!booking) return false;
          await tx.room.update({ where: { id: booking.roomId }, data: { state: 'reserved', revision: { increment: 1 } } });
          // The adapter names a record after its Prisma model. Use the same type here, or searches see two kinds of record.
          const record = { type: 'Booking', id, version: booking.revision };
          await transactionAudit(
            outbox,
            tx,
            carrier,
          )('booking.confirmed', {
            targets: [{ type: 'Booking', id }],
            changes: [{ field: 'status', before: 'held', after: booking.status, record }],
          });
          await chargeCard();
          return true;
        }),
      );
    },

    /** A real application puts these statements in its own migrations. */
    async createTables() {
      const [found] = await base.$queryRaw<{ ready: boolean }[]>`SELECT to_regclass(${table}) IS NOT NULL AS ready`;
      if (found?.ready) return;
      // Prisma sends one statement at a time.
      for (const statement of `CREATE SCHEMA IF NOT EXISTS ${schema};
        CREATE TABLE ${schema}.booking (id text PRIMARY KEY, room_id text NOT NULL, status text NOT NULL DEFAULT 'held', revision integer NOT NULL DEFAULT 1);
        CREATE TABLE ${schema}.room (id text PRIMARY KEY, state text NOT NULL DEFAULT 'free', revision integer NOT NULL DEFAULT 1);
        ${outboxSchemaSql(table)}`.split(/;\n/)) {
        if (statement.trim()) await base.$executeRawUnsafe(statement);
      }
    },

    close: () => base.$disconnect(),
  };
}
