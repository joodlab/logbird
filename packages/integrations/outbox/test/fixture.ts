import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { outboxSchemaSql } from '../src/index';

/** A scratch schema on the configured local Postgres, dropped by `drop()`. Every connection of `url` works inside it. */
export async function scratchSchema() {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('Use a local Postgres');
  const name = `outbox_test_${randomUUID().replaceAll('-', '')}`;
  url.searchParams.set('options', `-c search_path=${name}`);
  const pool = new pg.Pool({ connectionString: url.href });
  await pool.query(`CREATE SCHEMA ${name}; ${outboxSchemaSql()} CREATE TABLE booking (id text PRIMARY KEY, status text NOT NULL)`);
  return {
    url: url.href,
    pool,
    async drop() {
      await pool.query(`DROP SCHEMA ${name} CASCADE`);
      await pool.end();
    },
  };
}

export interface IngestRequest {
  /** Each event's exact text, by id. */
  bodies: Map<string, string>;
  ids: string[];
}
type Respond = (request: IngestRequest, response: ServerResponse, raw: IncomingMessage) => void;

export const accept: Respond = ({ ids }, response) => json(response, 202, { accepted: ids.length, ids, rejected: [], warnings: [] });
export function json(response: ServerResponse, status: number, body: unknown, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));
}

/** A scripted ingest endpoint for faults the real server cannot be asked for. `respond` is replaced by each test. */
export async function scriptedIngest() {
  const ingest = { endpoint: '', requests: [] as IngestRequest[], respond: accept as Respond, close: async () => undefined as void };
  const server = createServer((raw, response) => {
    const chunks: Buffer[] = [];
    raw.on('data', (chunk) => chunks.push(chunk));
    raw.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const events = JSON.parse(text).events as { id: string }[];
      // Compact JSON written by JSON.stringify parses and prints to the same text, so this recovers the sent bytes.
      const bodies = new Map(events.map((event) => [event.id, JSON.stringify(event)]));
      if (`{"events":[${[...bodies.values()].join(',')}]}` !== text) throw new Error('The request is not the stored event text');
      const request = { bodies, ids: events.map(({ id }) => id) };
      ingest.requests.push(request);
      ingest.respond(request, response, raw);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  ingest.endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  ingest.close = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return ingest;
}
