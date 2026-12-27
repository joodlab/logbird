import { changesBetween, type EventInput, Logbird, type LogbirdError } from '@logbird/sdk';
import type { CaptureOptions } from '@logbird/sdk/integration';
import type { Session } from './sessions';

/** What the resolvers read. They run when an event is recorded, so a guard may fill in `session` after capture began. */
export interface RequestContext {
  session?: Session;
}

export const reportError = ({ code, status }: Pick<LogbirdError, 'code' | 'status'>) => console.error('Audit:', code, status ?? '');

/** Identity comes from the session your server verified, never from a header or a field the caller sent. */
export function captureOptions(client: Logbird): CaptureOptions<RequestContext> {
  return {
    client,
    actor: ({ session }) => (session ? { type: 'user', ...session.user } : { type: 'anonymous' }),
    tenant: ({ session }) => session?.tenant,
    executor: () => ({ type: 'api', id: 'booking-api' }),
    onError: reportError,
  };
}

export interface Booking {
  id: string;
  tenantId: string;
  room: string;
  status: 'held' | 'confirmed';
  guestEmail: string;
  guestNote: string | null;
  notifiedAt: Date | null;
  revision: number;
}

/**
 * The only place that decides what a booking's history may show. A field that is not listed is not recorded, so a new
 * column stays private until someone adds it here.
 */
export function bookingChanges(before: Booking, after: Booking): NonNullable<EventInput['changes']> {
  const record = { type: 'booking', id: after.id, version: after.revision };
  const visible = ({ room, status, notifiedAt }: Booking) => ({ room, status, notified: notifiedAt !== null });
  const changes = changesBetween(visible(before), visible(after), { record });
  // Says that the note changed, and nothing about what it said.
  if (before.guestNote !== after.guestNote) changes.push({ field: 'guestNote', before: '[redacted]', after: '[redacted]', record });
  return changes;
}
