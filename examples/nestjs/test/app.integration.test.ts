import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { scratchHotel } from '@logbird/example-booking-service/testing';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';

const scratch = vi.hoisted(() => ({ hotel: undefined as unknown }));
vi.mock('@logbird/example-booking-service', async (original) => ({
  ...(await original<typeof import('@logbird/example-booking-service')>()),
  hotelFromEnv: () => scratch.hotel,
}));

let f: Awaited<ReturnType<typeof scratchHotel>>;
let app: INestApplication;
let url = '';
beforeAll(async () => {
  f = await scratchHotel();
  scratch.hotel = f.hotel;
  app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
}, 30_000);

const confirm = (id: string, token?: string, body: unknown = {}) =>
  fetch(`${url}/bookings/${id}/confirm?invite=private-token`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: {
      'content-type': 'application/json',
      'x-logbird-operation': 'chosen-by-the-caller',
      ...(token && { authorization: `Bearer ${token}` }),
    },
  });
const named = async (action: string) => (await f.events()).filter((event) => event.action === action);

it('follows one operation from the request to the retried job', async () => {
  const response = await confirm('bkg_101', 'demo-lina', { guestNote: 'Allergic to nuts' });
  expect([response.status, await response.json()]).toEqual([200, { id: 'bkg_101', status: 'confirmed', changed: true }]);
  expect(await (await confirm('bkg_101', 'demo-lina')).json()).toMatchObject({ changed: false });

  const [sent] = await vi.waitFor(
    async () => {
      const events = await named('booking.confirmation_sent');
      expect(events).toHaveLength(1);
      return events;
    },
    { timeout: 15_000, interval: 100 },
  );
  const [confirmed, ...more] = await named('booking.confirmed');
  expect(more).toEqual([]);
  expect(confirmed).toMatchObject({
    actor: { id: 'usr_lina' },
    tenant: { id: 'azure-hotels' },
    changes: [{ field: 'status', record: { id: 'bkg_101', version: 2 }, commit: { state: 'committed' } }, { field: 'guestNote' }],
  });
  const family = { operationId: confirmed?.context?.operationId, parentEventId: confirmed?.id };
  expect(await named('booking.confirmation_failed')).toMatchObject([{ outcome: 'failure', executor: { attempt: 1 }, context: family }]);
  expect(sent).toMatchObject({ executor: { type: 'worker', attempt: 2 }, context: family });
  expect((await named('http.post'))[0]).toMatchObject({
    context: { operationId: family.operationId },
    metadata: { path: '/bookings/bkg_101/confirm', status: 200 },
  });
});

it('records who was refused, and by which status', async () => {
  const before = (await named('http.post')).length;
  expect((await confirm('bkg_102')).status).toBe(401);
  expect((await confirm('bkg_102', 'demo-omar')).status).toBe(404);
  expect((await confirm('bkg_102', 'demo-lina', { guestNote: 7 })).status).toBe(400);
  const { rows } = await f.db.query(`SELECT status FROM booking WHERE id = 'bkg_102'`);
  expect(rows).toEqual([{ status: 'held' }]);
  const requests = await vi.waitFor(async () => {
    const events = (await named('http.post')).slice(before);
    expect(events).toHaveLength(3);
    return events;
  });
  expect(requests.map(({ actor, tenant, metadata }) => [actor?.id ?? actor?.type, tenant?.id, metadata?.status])).toEqual([
    ['anonymous', undefined, 401],
    ['usr_omar', 'cedar-inn', 404],
    ['usr_lina', 'azure-hotels', 400],
  ]);
  expect(await named('booking.confirm_refused')).toMatchObject([{ outcome: 'denied', tenant: { id: 'cedar-inn' } }]);
});

it('delivers what is still in memory when the application closes, and nothing private', async () => {
  const seen = (await f.events()).length;
  await confirm('bkg_102', 'demo-omar');
  await app.close();
  const events = f.received;
  expect(events.slice(seen).map(({ action }) => action)).toEqual(expect.arrayContaining(['booking.confirm_refused', 'http.post']));
  const everything = JSON.stringify(events);
  for (const text of ['nuts', 'private-token', 'chosen-by-the-caller', 'example.test']) expect(everything).not.toContain(text);
});

afterAll(async () => {
  await f.close();
}, 30_000);
