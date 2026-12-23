import { type Hotel, hotelFromEnv } from '@logbird/example-booking-service';

const shared = globalThis as { logbirdExampleHotel?: Hotel };

/** One set of connections per process. `next dev` reloads modules, so they are kept outside this one. */
export const hotel = (): Hotel => (shared.logbirdExampleHotel ??= hotelFromEnv());
