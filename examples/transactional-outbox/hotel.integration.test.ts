import { randomUUID } from 'node:crypto';
import { type EventInput, Logbird } from '@logbird/sdk';
import { createAudit } from '@logbird/sdk/integration';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { openHotel } from './hotel';

const databaseUrl = process.env.DATABASE_URL ?? '';
if (!['127.0.0.1', 'localhost'].includes(new URL(databaseUrl).hostname)) throw new Error('Use a local Postgres');
const schema = `hotel_test_${randomUUID().replaceAll('-', '')}`;
const automatic: EventInput[] = [];
const track = (event: EventInput) => void automatic.push(event);
// Nothing is sent: the test reads what each path would send.
const hotel = openHotel({ databaseUrl, schema, logbird: { track }, endpoint: 'http://127.0.0.1:1', apiKey: 'fictional' });
const client = Object.assign(new Logbird({ endpoint: 'http://127.0.0.1:1', apiKey: 'fictional' }), { track });

beforeAll(hotel.createTables, 30_000);
afterAll(async () => {
  await hotel.db.$executeRawUnsafe(`DROP SCHEMA ${schema} CASCADE`);
  await hotel.close();
}, 30_000);
beforeEach(async () => {
  await hotel.db.booking.deleteMany();
  await hotel.db.room.deleteMany();
  await hotel.db.$executeRawUnsafe(`DELETE FROM ${schema}.logbird_outbox`);
  await hotel.db.room.createMany({ data: [{ id: 'sea-view' }] });
  await hotel.db.booking.createMany({ data: [{ id: 'bkg_1', roomId: 'sea-view' }] });
  automatic.length = 0;
});

async function confirm(chargeCard = async () => undefined as void) {
  const tenant = () => ({ id: 'azure-hotels' });
  const audit = await createAudit({ client, actor: () => ({ id: 'usr_lina' }), tenant }, undefined, new Request('http://hotel.example'));
  const confirmed = await hotel.confirmBooking(audit, 'bkg_1', chargeCard);
  await audit.pending();
  return confirmed;
}
const durable = async (): Promise<EventInput[]> => {
  const rows = await hotel.outbox.list();
  return Promise.all(rows.map(async ({ id }) => JSON.parse((await hotel.outbox.get(id))?.body ?? 'null')));
};

it('records each write once: the booking in its transaction, the room after the commit', async () => {
  let duringTransaction = -1;
  expect(
    await confirm(async () => {
      duringTransaction = automatic.length;
    }),
  ).toBe(true);
  expect(duringTransaction).toBe(0);

  const [booking, ...otherBookings] = await durable();
  const [room, ...otherRooms] = automatic;
  expect([...otherBookings, ...otherRooms]).toEqual([]);
  expect(booking).toMatchObject({
    action: 'booking.confirmed',
    actor: { id: 'usr_lina' },
    tenant: { id: 'azure-hotels' },
    changes: [
      {
        field: 'status',
        before: 'held',
        after: 'confirmed',
        record: { type: 'Booking', id: 'bkg_1', version: 2 },
        commit: { state: 'committed', id: expect.stringMatching(/^\d+$/) },
      },
    ],
  });
  expect(room).toMatchObject({
    action: 'room.updated',
    actor: { id: 'usr_lina' },
    changes: [
      {
        field: 'state',
        before: 'free',
        after: 'reserved',
        record: { type: 'Room', id: 'sea-view', version: 2 },
        commit: { state: 'committed' },
      },
    ],
  });
  // Both paths carry the same request.
  expect(booking?.context?.operationId).toBe(room?.context?.operationId);
});

it('leaves neither a change nor an event when the transaction rolls back', async () => {
  await expect(
    confirm(async () => {
      throw new Error('card declined');
    }),
  ).rejects.toThrow('card declined');
  expect(await hotel.db.booking.findUnique({ where: { id: 'bkg_1' } })).toMatchObject({ status: 'held', revision: 1 });
  expect(await hotel.db.room.findUnique({ where: { id: 'sea-view' } })).toMatchObject({ state: 'free' });
  expect([...(await durable()), ...automatic]).toEqual([]);
});

it('records nothing more when the request is repeated, even at the same time', async () => {
  expect((await Promise.all([confirm(), confirm(), confirm()])).sort()).toEqual([false, false, true]);
  expect(await durable()).toHaveLength(1);
  expect(automatic).toHaveLength(1);
});
