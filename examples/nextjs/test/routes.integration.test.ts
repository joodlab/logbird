import type { Hotel } from '@logbird/example-booking-service';
import { scratchHotel } from '@logbird/example-booking-service/testing';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { GET } from '../src/app/api/bookings/[id]/history/route';
import { POST } from '../src/app/api/bookings/[id]/confirm/route';

// `after` needs a running Next server. Here it runs at once; README.md describes the same path on a real one.
const afterwards = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (run: () => Promise<unknown>) => afterwards.push(Promise.resolve().then(run)),
}));

let f: Awaited<ReturnType<typeof scratchHotel>>;
const shared = globalThis as { logbirdExampleHotel?: Hotel };
beforeAll(async () => {
  f = await scratchHotel();
  shared.logbirdExampleHotel = f.hotel;
}, 30_000);
afterAll(async () => {
  await Promise.all(afterwards);
  await f.close();
}, 30_000);

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const confirm = (id: string, token?: string, body: unknown = {}) =>
  POST(
    new NextRequest(`http://hotel.example/api/bookings/${id}/confirm?invite=private-token`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { ...(token && { authorization: `Bearer ${token}` }), 'x-request-id': 'chosen-by-the-caller' },
    }),
    params(id),
  );
const named = async (action: string) => (await f.events()).filter((event) => event.action === action);

it('gives the durable event and the request event one operation and the signed-in tenant', async () => {
  const response = await confirm('bkg_101', 'demo-lina', { guestNote: 'Allergic to nuts' });
  expect(await response.json()).toEqual({ id: 'bkg_101', status: 'confirmed', changed: true });
  expect(await (await confirm('bkg_101', 'demo-lina')).json()).toMatchObject({ changed: false });

  const confirmed = await named('booking.confirmed');
  expect(confirmed).toHaveLength(1);
  expect(confirmed[0]).toMatchObject({ actor: { id: 'usr_lina' }, tenant: { id: 'azure-hotels' } });
  const requests = await named('http.post');
  expect(requests).toHaveLength(2);
  expect(requests[0]).toMatchObject({
    actor: { id: 'usr_lina' },
    context: { operationId: confirmed[0]?.context?.operationId },
    metadata: { path: '/api/bookings/bkg_101/confirm', status: 200 },
  });
  const everything = JSON.stringify(await f.events());
  for (const text of ['nuts', 'private-token', 'chosen-by-the-caller']) expect(everything).not.toContain(text);
});

it('refuses a caller who is signed out, of another tenant or invalid, without changing the booking', async () => {
  expect((await confirm('bkg_102')).status).toBe(401);
  expect((await confirm('bkg_102', 'demo-omar')).status).toBe(404);
  expect((await confirm('bkg_102', 'demo-lina', { guestNote: 7 })).status).toBe(400);
  const { rows } = await f.db.query(`SELECT status FROM booking WHERE id = 'bkg_102'`);
  expect(rows).toEqual([{ status: 'held' }]);
  const requests = (await named('http.post')).slice(-3);
  expect(requests.map(({ actor, tenant, outcome }) => [actor?.id ?? actor?.type, tenant?.id, outcome])).toEqual([
    ['anonymous', undefined, 'failure'],
    ['usr_omar', 'cedar-inn', 'failure'],
    ['usr_lina', 'azure-hotels', 'failure'],
  ]);
});

it('answers a failed history read without saying why', async () => {
  const request = new NextRequest('http://hotel.example/api/bookings/bkg_101/history', { headers: { authorization: 'Bearer demo-lina' } });
  const response = await GET(request, params('bkg_101'));
  expect([response.status, await response.json()]).toEqual([502, { error: 'The history is unavailable. Try again.' }]);
});
