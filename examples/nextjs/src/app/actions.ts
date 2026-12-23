'use server';

import { sessionFor } from '@logbird/example-booking-service';
import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { actionAudit, currentSession } from '../lib/audit';
import { hotel } from '../lib/hotel';

/** Fictional sign-in. */
export async function signIn(form: FormData) {
  const token = String(form.get('token'));
  if (sessionFor(token)) (await cookies()).set('session', token, { httpOnly: true, sameSite: 'lax' });
}

/** A Server Action is a public endpoint: it checks the session itself, like a Route Handler. */
export async function confirmBooking(form: FormData) {
  const session = await currentSession();
  const audit = await actionAudit(session);
  if (!session) {
    audit('booking.confirm_refused', { outcome: 'denied', metadata: { reason: 'signed_out' } });
    return;
  }
  await hotel().confirm(audit, session, String(form.get('id')));
  revalidatePath('/');
}
