import { defineActions } from '@logbird/sdk';

/** What this application records. Stored events keep the name they were sent with, so add names instead of changing them. */
export const actions = defineActions({
  'booking.cancelled': { targets: ['booking'], description: 'Someone cancelled a booking.' },
  'booking.nights_reserved': { targets: ['booking'], description: 'A guest booked nights. The booking itself is recorded by its Prisma write.' },
  'guest.tier_synced': { targets: ['guest'], description: 'The guest-sync queue took over a tier from the loyalty system.' },
});
