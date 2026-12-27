import { withAudit } from '../../../../../lib/audit';
import { hotel } from '../../../../../lib/hotel';

export const POST = withAudit<{ id: string }>(async ({ request, params, session, audit }) => {
  const body = (await request.json().catch(() => ({}))) as { guestNote?: unknown } | null;
  const guestNote = body?.guestNote;
  if (guestNote !== undefined && (typeof guestNote !== 'string' || guestNote.length > 500)) {
    return Response.json({ error: 'guestNote must be text of at most 500 characters' }, { status: 400 });
  }
  const result = await hotel().confirm(audit, session, params.id, guestNote);
  if (result.status === 'not_found') return Response.json({ error: 'No such booking' }, { status: 404 });
  return Response.json({ id: params.id, status: result.booking.status, changed: result.status === 'confirmed' });
});
