import { serve } from '@hono/node-server';
import { createApp } from './app';
import { createDb } from './db';
import { client } from './logbird/client';
import { startWorker } from './worker';

const db = createDb(process.env.DATABASE_URL ?? '');
const worker = startWorker(db, { url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' });
const server = serve({ fetch: createApp(db).fetch, port: Number(process.env.PORT ?? 4732), hostname: '127.0.0.1' });

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, async () => {
    server.close();
    await worker.close();
    await client.shutdown().catch(() => console.error('Some audit events were not delivered'));
    await db.$disconnect();
  });
