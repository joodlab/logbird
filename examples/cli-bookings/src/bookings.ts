import { type AuditVariables } from '@logbird/hono';
import { withPrismaAudit } from '@logbird/prisma';
import { Hono } from 'hono';
import type { Db } from './db';
import { auditFor } from './logbird/hono';
import type { SessionEnv } from './session';

type Env = { Variables: SessionEnv['Variables'] & AuditVariables };

export function bookingRoutes(db: Db) {
  return (
    new Hono<Env>()
      .get('/', async (c) => c.json(await db.booking.findMany()))
      .post('/', async (c) => {
        const { guestId, nights } = await c.req.json<{ guestId: string; nights: { date: string; rate: number }[] }>();
        const booking = await withPrismaAudit(c.var.audit, () => db.booking.create({ data: { guestId, nights: { create: nights } } }));
        auditFor(c)('booking.nights_reserved', { targets: [{ type: 'booking', id: booking.id }], metadata: { nights: nights.length } });
        return c.json(booking, 201);
      })
      .post('/:id/cancel', async (c) => {
        const id = c.req.param('id');
        await withPrismaAudit(c.var.audit, () => db.booking.update({ where: { id }, data: { status: 'cancelled' } }));
        auditFor(c)('booking.cancelled', { targets: [{ type: 'booking', id }] });
        return c.body(null, 204);
      })
      // Known gap, accepted in logbird.baseline.json: the write is recorded, but not who made it.
      .put('/:id/notes', async (c) => {
        const { notes } = await c.req.json<{ notes: string }>();
        await db.booking.update({ where: { id: c.req.param('id') }, data: { notes } });
        return c.body(null, 204);
      })
  );
}
