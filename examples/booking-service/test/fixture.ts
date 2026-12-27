import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EventInput } from '@logbird/sdk';
import { Queue } from 'bullmq';
import pg from 'pg';
import { type HotelOptions, openHotel } from '../src/index';

/** The hotel in its own Postgres schema and Redis prefix, with an ingest endpoint that keeps what it receives. */
export async function scratchHotel(options: Pick<HotelOptions, 'sendMail'> = {}) {
  const databaseUrl = process.env.DATABASE_URL ?? '';
  const redisUrl = process.env.REDIS_URL ?? '';
  for (const url of [databaseUrl, redisUrl]) {
    if (!['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) throw new Error('Use local services');
  }
  const received: EventInput[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { events } = JSON.parse(body) as { events: EventInput[] };
    received.push(...events);
    const ids = events.map(({ id }) => id);
    response.writeHead(202, { 'Content-Type': 'application/json' }).end(JSON.stringify({ accepted: ids.length, ids, rejected: [], warnings: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const schema = `hotel_test_${randomUUID().replaceAll('-', '')}`;
  const hotel = openHotel({ databaseUrl, redisUrl, endpoint, ingestKey: 'fictional', schema, ...options });
  await hotel.setup();
  const db = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}`, max: 1 });

  return {
    hotel,
    db,
    received,
    /** Everything Logbird has received once nothing is left to send. */
    async events() {
      await hotel.logbird.flush();
      await hotel.outbox.drain();
      return received;
    },
    async close() {
      await hotel.close();
      await db.query(`DROP SCHEMA ${schema} CASCADE`);
      await db.end();
      for (const name of ['confirmations', 'logbird-outbox']) {
        const queue = new Queue(name, { connection: { url: redisUrl }, prefix: `{${schema}}` });
        await queue.obliterate({ force: true });
        await queue.close();
      }
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
