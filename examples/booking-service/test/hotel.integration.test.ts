import type { EventInput } from '@logbird/sdk';
import { createAudit } from '@logbird/sdk/integration';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { type Session, sessionFor } from '../src/index';
import { scratchHotel } from './fixture';

let f: Awaited<ReturnType<typeof scratchHotel>>;
const mailed: string[] = [];
const sendMail = async (to: string, _booking: unknown, attempt: number) => {
  mailed.push(to);
  if (attempt < 3) throw Object.assign(new Error(`No answer while writing to ${to}`), { code: 'MAIL_TIMEOUT' });
};
beforeAll(async () => {
  f = await scratchHotel({ sendMail });
}, 30_000);
afterAll(() => f.close(), 30_000);

const lina = sessionFor('demo-lina') as Session;
const omar = sessionFor('demo-omar') as Session;
async function confirm(session: Session, id: string, note?: string) {
  const audit = await createAudit(f.hotel.capture, { session }, new Request('http://hotel.example', { method: 'POST' }));
  const result = await f.hotel.confirm(audit, session, id, note);
  await audit.pending();
  return result.status;
}
const about = async (id: string) => (await f.events()).filter(({ targets }) => targets?.[0]?.id === id);
const row = async (id: string) => (await f.db.query('SELECT status, revision, notified_at FROM booking WHERE id = $1', [id])).rows[0];

it('records one confirmation for simultaneous requests, with its record, version and commit', async () => {
  const answers = await Promise.all([1, 2, 3].map(() => confirm(lina, 'bkg_101', 'Quiet room, recovering from surgery')));
  expect(answers.sort()).toEqual(['confirmed', 'unchanged', 'unchanged']);
  const events = await about('bkg_101');
  expect(events).toHaveLength(1);
  const [event] = events as [EventInput];
  const evidence = { record: { type: 'booking', id: 'bkg_101', version: 2 }, commit: { state: 'committed', id: expect.stringMatching(/^\d+$/) } };
  expect(event).toMatchObject({
    action: 'booking.confirmed',
    actor: { type: 'user', id: 'usr_lina' },
    tenant: { id: 'azure-hotels' },
    executor: { type: 'api', id: 'booking-api' },
    changes: [
      { field: 'status', before: 'held', after: 'confirmed', ...evidence },
      { field: 'guestNote', before: '[redacted]', after: '[redacted]', ...evidence },
    ],
  });
  const { rows } = await f.db.query('SELECT pg_xact_status($1::xid8) AS status', [event.changes?.[0]?.commit?.id]);
  expect(rows[0].status).toBe('committed');
});

it("changes nothing of another tenant's booking, and records the refusal under the caller's tenant", async () => {
  expect(await confirm(omar, 'bkg_102')).toBe('not_found');
  expect(await row('bkg_102')).toMatchObject({ status: 'held', revision: 1 });
  expect(await about('bkg_102')).toMatchObject([{ action: 'booking.confirm_refused', outcome: 'denied', tenant: { id: 'cedar-inn' } }]);
});

it('keeps the booking held when its event cannot be stored', async () => {
  await f.db.query('ALTER TABLE logbird_outbox RENAME TO logbird_outbox_away');
  try {
    await expect(confirm(lina, 'bkg_102')).rejects.toThrow('logbird_outbox');
  } finally {
    await f.db.query('ALTER TABLE logbird_outbox_away RENAME TO logbird_outbox');
  }
  expect(await row('bkg_102')).toMatchObject({ status: 'held', revision: 1 });
});

it('links each attempt of the job to the request that caused it', async () => {
  await f.hotel.startWorkers();
  await confirm(omar, 'bkg_201');
  await vi.waitFor(async () => expect((await row('bkg_201')).notified_at).not.toBeNull(), { timeout: 15_000, interval: 100 });
  const events = await vi.waitFor(async () => {
    const found = await about('bkg_201');
    expect(found).toHaveLength(4);
    return found;
  });
  const [confirmed, ...attempts] = events.sort((a, b) => String(a.occurredAt).localeCompare(String(b.occurredAt)));
  expect(confirmed?.action).toBe('booking.confirmed');
  expect(attempts.map(({ action, outcome, executor }) => [action, outcome, executor?.attempt])).toEqual([
    ['booking.confirmation_failed', 'failure', 1],
    ['booking.confirmation_failed', 'failure', 2],
    ['booking.confirmation_sent', undefined, 3],
  ]);
  for (const event of attempts) {
    expect(event).toMatchObject({
      actor: { id: 'usr_omar' },
      tenant: { id: 'cedar-inn' },
      executor: { type: 'worker', id: 'mailer', jobId: 'confirmation-bkg_201' },
      context: { operationId: confirmed?.context?.operationId, parentEventId: confirmed?.id },
    });
  }
  expect(attempts[2]?.changes).toMatchObject([
    { field: 'notified', before: false, after: true, record: { id: 'bkg_201', version: 3 }, commit: { state: 'committed' } },
  ]);
});

it('never sends what a guest wrote, or an address, to Logbird', async () => {
  const everything = JSON.stringify(await f.events());
  expect(mailed).toContain('rana@example.test');
  for (const secret of ['surgery', 'example.test']) expect(everything).not.toContain(secret);
});
