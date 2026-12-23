import { hotelFromEnv } from './index';

const hotel = hotelFromEnv();
await hotel.setup();
await hotel.startWorkers();
console.log('Workers running');
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void hotel.close());
