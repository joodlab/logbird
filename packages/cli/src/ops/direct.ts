import { createRequire } from 'node:module';
import { join } from 'node:path';
import { CliError } from '../files.ts';
import { type Environment, redact } from './installation.ts';

/** Connections from this machine, with the drivers the checkout installs. The CLI package itself has none. */
interface PostgresClient {
  connect(): Promise<unknown>;
  query<T>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>;
  end(): Promise<void>;
}
interface RedisClient {
  connect(): Promise<unknown>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
  disconnect(): void;
  on(event: 'error', listener: () => void): unknown;
}

function driver<T>(root: string, name: string): T {
  try {
    return createRequire(join(root, 'package.json'))(name) as T;
  } catch {
    throw new CliError(`This checkout has no dependencies installed. Run pnpm install in ${root}.`);
  }
}

export const withDatabase = (url: string, name: string): string => {
  const changed = new URL(url);
  changed.pathname = `/${name}`;
  return changed.href;
};

export async function onPostgres<T>(root: string, url: string, work: (client: PostgresClient) => Promise<T>): Promise<T> {
  const { Client } = driver<{ Client: new (options: { connectionString: string; connectionTimeoutMillis: number }) => PostgresClient }>(root, 'pg');
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    return await work(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

export async function onRedis<T>(root: string, url: string, work: (client: RedisClient) => Promise<T>): Promise<T> {
  const { Redis } = driver<{ Redis: new (url: string, options: object) => RedisClient }>(root, 'ioredis');
  const client = new Redis(url, { lazyConnect: true, connectTimeout: 5000, maxRetriesPerRequest: 0, retryStrategy: () => null });
  // The rejected command carries the error.
  client.on('error', () => undefined);
  try {
    await client.connect();
    return await work(client);
  } finally {
    client.disconnect();
  }
}

/** One ClickHouse statement over HTTP, without a database: every name in the statement is complete. */
export async function clickhouseHttp(env: Environment, sql: string): Promise<string> {
  const url = new URL(env.CLICKHOUSE_URL ?? '');
  const response = await fetch(url.origin, {
    method: 'POST',
    headers: { 'X-ClickHouse-User': env.CLICKHOUSE_USER ?? '', 'X-ClickHouse-Key': env.CLICKHOUSE_PASSWORD ?? '' },
    body: sql,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(redact(text, env).slice(0, 300));
  return text.trim();
}
