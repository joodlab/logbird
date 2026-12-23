import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CliError } from '../files.ts';
import { clickhouseHttp, onPostgres, onRedis, withDatabase } from './direct.ts';
import { readinessChecks } from './doctor.ts';
import { type Environment, reason, redact, type Shell, type Target } from './installation.ts';
import { type Check, fail, type OpsReport, pass, report, skipped } from './report.ts';
import { migrationCommands } from './restore.ts';

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]', 'host.docker.internal']);
/** Written on both databases when this command creates them. Without it, a database is someone else's. */
const MARK = 'Fictional data of logbird dev';

export interface DevNames {
  database: string;
  prefix: string;
  origin: string;
  port: number;
  serverPort: number;
}
export function devNames(name: string, port: number): DevNames {
  if (!/^[a-z][a-z0-9_]{0,30}$/.test(name))
    throw new CliError('--name may hold up to 31 lowercase letters, digits and underscores, and starts with a letter.');
  if (!Number.isInteger(port) || port < 1024 || port > 65_534) throw new CliError('--port must be a number from 1024 to 65534.');
  const database = `logbird_dev_${name}`;
  return { database, prefix: `{${database}}`, origin: `http://localhost:${port}`, port, serverPort: port + 1 };
}

/** The environment of the namespace. It keeps the credentials of the environment file and replaces every name and address. */
export function devEnvironment(env: Environment, names: DevNames): Environment {
  for (const key of ['DATABASE_URL', 'CLICKHOUSE_URL', 'REDIS_URL']) {
    if (!env[key]) throw new CliError(`${key} is not set in the environment file. logbird dev uses databases that already run, and starts none.`);
    let host: string;
    try {
      host = new URL(env[key]).hostname;
    } catch {
      throw new CliError(`${key} is not a valid URL.`);
    }
    if (!LOCAL.has(host))
      throw new CliError(`${key} is not on this machine. logbird dev refuses remote databases, because one could be in production.`);
  }
  const localMail = LOCAL.has(env.SMTP_HOST ?? '');
  return {
    ...env,
    NODE_ENV: 'development',
    DATABASE_URL: withDatabase(env.DATABASE_URL as string, names.database),
    DIRECT_URL: '',
    // Without a path or query, because either can name another database.
    CLICKHOUSE_URL: new URL(env.CLICKHOUSE_URL as string).origin,
    CLICKHOUSE_DATABASE: names.database,
    // The restricted user is shared by every database on the server, and its rules name `logbird` only.
    CLICKHOUSE_QUERY_USER: '',
    CLICKHOUSE_QUERY_PASSWORD: '',
    BULLMQ_PREFIX: names.prefix,
    PORT: String(names.serverPort),
    APP_URL: names.origin,
    SERVER_URL: `http://127.0.0.1:${names.serverPort}`,
    LOGBIRD_SERVER_URL: `http://127.0.0.1:${names.serverPort}`,
    LOGBIRD_SITE_URL: '',
    TRUST_PROXY: '1',
    TRUSTED_ORIGINS: '',
    AUTH_SIGNUP: 'open',
    AUTH_LOG_SIGN_IN_CODES: localMail ? 'false' : 'true',
    // Only a mail catcher on this machine receives mail.
    SMTP_HOST: localMail ? (env.SMTP_HOST as string) : '',
    SMTP_USER: localMail ? (env.SMTP_USER ?? '') : '',
    SMTP_PASSWORD: localMail ? (env.SMTP_PASSWORD ?? '') : '',
    POSTMARK_SERVER_TOKEN: '',
  };
}

type Existing = 'absent' | 'ours' | 'foreign';
export async function serviceChecks(target: Target, names: DevNames): Promise<{ checks: Check[]; postgres: Existing; clickhouse: Existing }> {
  const { env, root } = target;
  const checks: Check[] = [];
  const found: { postgres: Existing; clickhouse: Existing } = { postgres: 'absent', clickhouse: 'absent' };
  const attempt = async (id: string, work: () => Promise<string>) => {
    try {
      checks.push(pass(id, await work()));
    } catch (error) {
      if (error instanceof CliError) throw error;
      checks.push(
        fail(
          id,
          `Not usable: ${redact(String((error as Error).message || (error as { code?: string }).code), env)}`,
          'Start your shared service. logbird dev does not start a database.',
        ),
      );
    }
  };
  const state = (comment: string | null | undefined): Existing => (comment === undefined ? 'absent' : comment === MARK ? 'ours' : 'foreign');
  await attempt('postgres', () =>
    onPostgres(root, env.DATABASE_URL as string, async (client) => {
      const { rows } = await client.query<{ version: string; comment: string | null | undefined }>(
        `SELECT current_setting('server_version') AS version, (SELECT json_build_array(shobj_description(oid, 'pg_database')) FROM pg_database WHERE datname = $1) AS comment`,
        [names.database],
      );
      const comment = rows[0]?.comment as unknown as [string | null] | null;
      found.postgres = state(comment === null ? undefined : comment?.[0]);
      return `${rows[0]?.version} answers.`;
    }),
  );
  await attempt('clickhouse', async () => {
    const version = await clickhouseHttp(env, 'SELECT version()');
    const row = await clickhouseHttp(env, `SELECT comment FROM system.databases WHERE name = '${names.database}' FORMAT JSONEachRow`);
    found.clickhouse = state(row ? (JSON.parse(row) as { comment: string }).comment : undefined);
    return `${version} answers.`;
  });
  await attempt('redis', () =>
    onRedis(root, env.REDIS_URL as string, async (client) => {
      const key = `${names.prefix}:check:${randomUUID()}`;
      await client.set(key, 'ok', 'EX', 30);
      const value = await client.get(key);
      await client.del(key);
      if (value !== 'ok') throw new Error('it did not return the value that was written');
      return 'A key was written, read and removed.';
    }),
  );
  if (checks.every((check) => check.status === 'pass')) {
    const foreign = (['postgres', 'clickhouse'] as const).filter((store) => found[store] === 'foreign');
    checks.push(
      foreign.length
        ? fail(
            'namespace',
            `${names.database} exists in ${foreign.join(' and ')}, and logbird dev did not create it.`,
            'Choose another --name. It is not touched.',
          )
        : pass(
            'namespace',
            `${names.database}: Postgres ${found.postgres === 'ours' ? 'has it' : 'will get it'}, ClickHouse ${found.clickhouse === 'ours' ? 'has it' : 'will get it'}.`,
          ),
    );
  }
  return { checks, ...found };
}

/** On every address: `localhost` can be IPv4 or IPv6, and one program can hold only one of them. */
async function portFree(port: number): Promise<boolean> {
  for (const host of ['127.0.0.1', '::1', '::']) {
    const free = await new Promise<boolean>((done) => {
      const server = createServer();
      server.once('error', (error: NodeJS.ErrnoException) => done(error.code !== 'EADDRINUSE' && error.code !== 'EACCES'));
      server.listen(port, host, () => server.close(() => done(true)));
    });
    if (!free) return false;
  }
  return true;
}

function stop(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  // The watchers have children of their own, which a signal to the parent alone leaves running.
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
}
const ended = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>((done) => child.once('exit', () => done()));

async function ready(origin: string, children: { name: string; child: ChildProcess }[], seconds: number): Promise<Check[]> {
  const until = Date.now() + seconds * 1000;
  for (;;) {
    const stopped = children.find(({ child }) => child.exitCode !== null);
    if (stopped) return [fail(stopped.name, `It stopped with code ${stopped.child.exitCode}.`)];
    const checks = await readinessChecks(origin);
    if (checks.every((check) => check.status !== 'fail') || Date.now() > until) return checks;
    await delay(1000);
  }
}

export interface DevOptions {
  name: string;
  port: number;
  /** Stop after the checks instead of serving. */
  check: boolean;
  execute: boolean;
  say: (text: string) => void;
}
export async function runDev(target: Target, run: Shell, options: DevOptions): Promise<OpsReport> {
  const names = devNames(options.name, options.port);
  const env = devEnvironment(target.env, names);
  const logs = join(target.root, '.tmp', 'logbird-dev', options.name);
  const plan = [
    `Create ${names.database} in the running Postgres and ClickHouse, if it is not there. No database server is started.`,
    'Run the migrations in it. SQL mode stays off, because its user belongs to the whole ClickHouse server.',
    `Start the server on port ${names.serverPort}, the worker, and the console on ${names.origin}. The queue prefix is ${names.prefix}.`,
    'Sign in as a fictional person, create a project, send an event and read it back.',
    options.check ? 'Stop the three processes. The databases stay.' : 'Serve until you press Ctrl+C. The databases stay.',
  ];
  const { checks, postgres, clickhouse } = await serviceChecks(target, names);
  for (const port of [names.port, names.serverPort])
    checks.push((await portFree(port)) ? pass(`port ${port}`, 'Free.') : fail(`port ${port}`, 'Another program uses it.', 'Choose another --port.'));
  const failed = () => checks.some((check) => check.status === 'fail');
  if (!options.execute || failed()) return report('dev', { plan, checks });

  if (postgres === 'absent')
    await onPostgres(target.root, target.env.DATABASE_URL as string, async (client) => {
      await client.query(`CREATE DATABASE ${names.database}`);
      await client.query(`COMMENT ON DATABASE ${names.database} IS '${MARK}'`);
    });
  if (clickhouse === 'absent') await clickhouseHttp(target.env, `CREATE DATABASE ${names.database} COMMENT '${MARK}'`);
  for (const { args, cwd } of migrationCommands(target.root)) {
    const result = run(process.execPath, args, { cwd, env });
    if (result.code !== 0) {
      checks.push(fail('migrations', reason(result, env)));
      return report('dev', { executed: true, plan, checks });
    }
  }
  checks.push(pass('migrations', 'Current in both databases.'));

  mkdirSync(logs, { recursive: true });
  const tsx = join(target.root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const watch = options.check ? [tsx] : [tsx, 'watch', '--clear-screen=false'];
  const children: { name: string; child: ChildProcess }[] = [];
  const start = (name: string, cwd: string, args: string[], port: number) => {
    const log = openSync(join(logs, `${name}.log`), 'w', 0o600);
    const child = spawn(process.execPath, args, {
      cwd: join(target.root, cwd),
      // The console’s dev server reads PORT too, and prefers it to its own option.
      env: { ...process.env, ...env, PORT: String(port) },
      stdio: ['ignore', log, log],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    closeSync(log);
    children.push({ name, child });
  };
  let interrupted: (() => void) | undefined;
  const interruption = new Promise<void>((done) => (interrupted = done));
  const onSignal = () => interrupted?.();
  process.on('SIGINT', onSignal).on('SIGTERM', onSignal);
  try {
    start('server', 'apps/server', [...watch, 'src/index.ts'], names.serverPort);
    start('worker', 'apps/worker', [...watch, 'src/index.ts'], names.serverPort);
    start(
      'console',
      'apps/app',
      [join(target.root, 'node_modules', 'vite', 'bin', 'vite.js'), 'dev', '--port', String(names.port), '--strictPort'],
      names.port,
    );
    checks.push(...((await Promise.race([ready(names.origin, children, 120), interruption])) ?? [fail('start', 'Interrupted.')]));
    if (!failed()) checks.push(await workerCheck(join(logs, 'worker.log')));
    if (!failed())
      checks.push(
        env.SMTP_HOST
          ? roundTrip(target, run, env, names, join(logs, 'fixture.json'))
          : skipped(
              'round trip',
              'SMTP_HOST is not on this machine, so no sign-in code could be received.',
              `The code is in ${join(logs, 'server.log')} when you sign in.`,
            ),
      );
    if (!failed() && !options.check) {
      options.say(`Logbird runs on ${names.origin}. Logs: ${logs}. Press Ctrl+C to stop.\n`);
      await Promise.race([interruption, ...children.map(({ child }) => ended(child))]);
      const lost = children.find(({ child }) => child.exitCode !== null && child.exitCode !== 0);
      if (lost) checks.push(fail(lost.name, `It stopped with code ${lost.child.exitCode}. Read ${join(logs, `${lost.name}.log`)}.`));
    }
  } finally {
    for (const { child } of children) stop(child);
    await Promise.race([Promise.all(children.map(({ child }) => ended(child))), delay(30_000)]);
    process.off('SIGINT', onSignal).off('SIGTERM', onSignal);
  }
  return report('dev', {
    executed: true,
    plan,
    checks,
    data: { ...names, logs },
    next: [
      `${names.database} stays in Postgres and ClickHouse for the next run.`,
      ...(failed() ? [`Read the logs in ${logs}. They can hold sign-in codes of fictional accounts.`] : []),
    ],
  });
}

async function workerCheck(log: string): Promise<Check> {
  for (let attempt = 0; attempt < 30; attempt++) {
    if (readFileSync(log, 'utf8').includes('"worker.ready"')) return pass('worker', 'It reports worker.ready.');
    await delay(1000);
  }
  return fail('worker', 'It did not report worker.ready.', `Read ${log}.`);
}

/** scripts/selfhost-smoke.mjs signs in through the local mail catcher. Its second run reads back what the first one stored. */
function roundTrip(target: Target, run: Shell, env: Environment, names: DevNames, state: string): Check {
  const script = (flag: string) =>
    run(process.execPath, [join(target.root, 'scripts', 'selfhost-smoke.mjs'), flag], {
      cwd: target.root,
      env: { ...env, BASE_URL: names.origin, SELFHOST_STATE: state, COMPOSE_PROJECT_NAME: 'logbird-selfhost-dev' },
    });
  if (!existsSync(state)) {
    const created = script('--smtp');
    if (created.code !== 0 || !created.out.includes('PASS')) return fail('round trip', reason(created, env));
  }
  const read = script('--verify');
  return read.code === 0 && read.out.includes('PASS')
    ? pass('round trip', 'Sign-in, project, settings, an accepted event and its read key work, and were read back.')
    : fail('round trip', reason(read, env), `Delete ${state} to start with a new fictional account.`);
}
