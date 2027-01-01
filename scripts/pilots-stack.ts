import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { freemem } from 'node:os';
import { resolve } from 'node:path';
import { createClickHouseClient } from '@logbird/clickhouse';
import { Redis } from 'ioredis';
import { Client } from 'pg';

const ROOT = resolve(import.meta.dirname, '..');
const MAILPIT = 'http://127.0.0.1:8025/api/v1';
const PORTS = { first: 4720, last: 4729 };

function assertLoopback(value: string | undefined, label: string): URL {
  assert(value, `Missing ${label}`);
  const url = new URL(value);
  assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), `Only local services are used: ${label} is not a loopback address`);
  return url;
}

async function freePort(first = PORTS.first): Promise<number> {
  for (let port = first; port <= PORTS.last; port++) {
    const probe = createServer().listen(port, '127.0.0.1');
    try {
      await once(probe, 'listening');
      await new Promise((done) => probe.close(done));
      return port;
    } catch {
      // Another local process owns this port. It is left alone.
    }
  }
  throw new Error(`No free port from ${first} to ${PORTS.last}`);
}

export type PilotStack = Awaited<ReturnType<typeof openStack>>;

export interface StackOptions {
  /** Part of the scratch namespace, so a leftover names the command that made it. */
  label?: string;
  /** API processes on the same databases, each on its own port. */
  servers?: number;
  /** Extra settings of the API processes. */
  env?: Record<string, string>;
  /** Extra Node.js arguments of the API processes. */
  nodeArgs?: string[];
}

/**
 * An isolated Logbird on the shared local services: its own Postgres database, ClickHouse database and Redis prefix, and
 * its API processes. It changes `process.env`, so import modules that read the environment only after it resolves.
 */
export async function openStack({ label = 'pilots', servers: serverCount = 1, env = {}, nodeArgs = [] }: StackOptions = {}) {
  assert(freemem() >= 5 * 1024 ** 3, 'Wait for at least 5 GiB of free memory');
  const databaseUrl = assertLoopback(process.env.DATABASE_URL, 'DATABASE_URL');
  assertLoopback(process.env.CLICKHOUSE_URL, 'CLICKHOUSE_URL');
  const redisUrl = assertLoopback(process.env.REDIS_URL, 'REDIS_URL').toString();
  assert(['localhost', '127.0.0.1', '::1'].includes(process.env.SMTP_HOST ?? ''), 'The local Mailpit is needed as SMTP_HOST');

  const name = `logbird_${label}_scratch_${randomBytes(5).toString('hex')}`;
  const prefix = `{${name}}`;
  const mailboxes = new Set<string>();
  const adminUrl = new URL(databaseUrl);
  adminUrl.pathname = '/postgres';
  databaseUrl.pathname = `/${name}`;
  const postgres = new Client({ connectionString: adminUrl.toString() });
  const clickhouse = createClickHouseClient({ ...process.env, CLICKHOUSE_DATABASE: 'default' });
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 2 });
  let postgresOid: string | undefined;
  let clickhouseUuid: string | undefined;
  let servers: ChildProcess[] = [];
  const ports: number[] = [];
  let log = '';
  let neighbors: string[] = [];

  const postgresId = async () => (await postgres.query<{ oid: string }>('SELECT oid::text FROM pg_database WHERE datname = $1', [name])).rows[0]?.oid;
  const clickhouseId = async () => {
    const result = await clickhouse.query({
      query: 'SELECT toString(uuid) AS uuid FROM system.databases WHERE name = {name:String}',
      query_params: { name },
      format: 'JSONEachRow',
    });
    return (await result.json<{ uuid: string }>())[0]?.uuid;
  };
  /** Lasting databases of other work on the shared servers. Scratch databases of parallel runs may come and go. */
  const otherDatabases = async () => {
    const inPostgres = await postgres.query<{ name: string }>('SELECT datname AS name FROM pg_database WHERE NOT datistemplate');
    const inClickhouse = await clickhouse.query({ query: 'SELECT name FROM system.databases', format: 'JSONEachRow' });
    return [
      ...inPostgres.rows.map((row) => `postgres/${row.name}`),
      ...(await inClickhouse.json<{ name: string }>()).map((row) => `clickhouse/${row.name}`),
    ].filter((entry) => !entry.includes('scratch'));
  };

  async function run(args: string[], cwd: string) {
    const child = spawn(process.execPath, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += String(chunk)));
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, `${args.at(-1)} failed:\n${output.slice(-2000)}`);
  }

  async function stopServer() {
    await Promise.all(
      servers.map(async (server) => {
        if (server.exitCode !== null || server.signalCode !== null) return;
        const exited = once(server, 'exit');
        server.kill();
        await exited;
      }),
    );
    servers = [];
  }

  async function startProcess(port: number) {
    const child = spawn(process.execPath, [...nodeArgs, '--import', 'tsx', 'src/index.ts'], {
      cwd: resolve(ROOT, 'apps/server'),
      env: { ...process.env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    servers.push(child);
    await new Promise<void>((ready, fail) => {
      const timeout = setTimeout(() => fail(new Error(`The API did not start:\n${log.slice(-2000)}`)), 60_000);
      let own = '';
      let up = false;
      const read = (chunk: unknown) => {
        log += String(chunk);
        // Processes share the log, so readiness is read from this one's own output.
        if (up) return;
        own += String(chunk);
        if (own.includes('"event":"server.ready"')) {
          up = true;
          clearTimeout(timeout);
          ready();
        }
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.once('exit', (code) => {
        clearTimeout(timeout);
        fail(new Error(`The API exited with ${code}:\n${log.slice(-2000)}`));
      });
    });
  }
  /** One after another: starting is the most expensive moment of a process. */
  async function startServer() {
    for (const port of ports) await startProcess(port);
  }

  async function ownedRedisKeys() {
    const keys: string[] = [];
    for await (const page of redis.scanStream({ match: `${prefix}*`, count: 500 })) keys.push(...(page as string[]));
    return keys;
  }

  async function deleteMail() {
    for (const address of mailboxes) {
      const found = await fetch(`${MAILPIT}/search?${new URLSearchParams({ query: `to:${address}` })}`);
      const { messages } = (await found.json()) as { messages: { ID: string; To: { Address: string }[] }[] };
      const IDs = messages.filter((message) => message.To.some(({ Address }) => Address === address)).map(({ ID }) => ID);
      if (!IDs.length) continue;
      const removed = await fetch(`${MAILPIT}/messages`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ IDs }),
      });
      assert(removed.ok, 'Mailpit did not delete the messages of this run');
    }
  }

  /** Removes exactly what this run created and returns how many other databases are still there. Each step runs even when another fails. */
  async function close() {
    await stopServer();
    const steps = [
      deleteMail,
      async () => {
        const keys = await ownedRedisKeys();
        if (keys.length) await redis.del(...keys);
        assert.equal((await ownedRedisKeys()).length, 0, 'Redis keys of this run remain');
      },
      async () => {
        if (!postgresOid) return;
        assert.equal(await postgresId(), postgresOid, `Postgres database ${name} is not the one this run created`);
        await postgres.query(`DROP DATABASE "${name}"`);
        assert.equal(await postgresId(), undefined);
      },
      async () => {
        if (!clickhouseUuid) return;
        assert.equal(await clickhouseId(), clickhouseUuid, `ClickHouse database ${name} is not the one this run created`);
        await clickhouse.command({ query: `DROP DATABASE ${name} SYNC` });
        assert.equal(await clickhouseId(), undefined);
      },
      async () => {
        const left = await otherDatabases();
        assert.deepEqual(
          neighbors.filter((neighbor) => !left.includes(neighbor)),
          [],
          'A database of other work disappeared during the run',
        );
      },
    ];
    const errors: unknown[] = [];
    for (const step of steps) await step().catch((error: unknown) => errors.push(error));
    await Promise.allSettled([postgres.end(), clickhouse.close(), redis.quit()]);
    if (errors.length) throw new AggregateError(errors, `Cleanup of ${name} is incomplete: ${errors.map(String).join('; ')}`);
    return neighbors.length;
  }

  try {
    await postgres.connect();
    assert.equal(await postgresId(), undefined);
    assert.equal(await clickhouseId(), undefined);
    neighbors = await otherDatabases();
    console.log(`Scratch namespace: ${name}`);
    await postgres.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    postgresOid = await postgresId();
    await clickhouse.command({ query: `CREATE DATABASE ${name}` });
    clickhouseUuid = await clickhouseId();

    for (let index = 0; index < serverCount; index++) ports.push(await freePort((ports.at(-1) ?? PORTS.first - 1) + 1));
    const endpoints = ports.map((port) => `http://127.0.0.1:${port}`);
    const endpoint = endpoints[0] as string;
    Object.assign(process.env, {
      DATABASE_URL: databaseUrl.toString(),
      CLICKHOUSE_DATABASE: name,
      // The shared restricted query user has no grants on a scratch database, so scoped reads use the main client.
      CLICKHOUSE_QUERY_USER: '',
      CLICKHOUSE_QUERY_PASSWORD: '',
      BULLMQ_PREFIX: prefix,
      AUTH_SIGNUP: 'open',
      NODE_ENV: 'development',
      PORT: String(ports[0]),
      APP_URL: endpoint,
      SERVER_URL: endpoint,
      ...env,
    });
    await run([resolve(ROOT, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'], resolve(ROOT, 'packages/database'));
    await run(['--import', 'tsx', 'scripts/migrate.ts'], resolve(ROOT, 'packages/clickhouse'));
    await startServer();
    return { name, endpoint, endpoints, redis, mailboxes, ownedRedisKeys, startServer, stopServer, close, log: () => log };
  } catch (error) {
    await close().catch((cleanup: unknown) => console.error(cleanup));
    throw error;
  }
}
