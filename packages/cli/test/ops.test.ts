import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { HELP } from '../src/main.ts';
import { type Manifest, manifestHash, readSet, runBackup } from '../src/ops/backup.ts';
import { PROFILES } from '../src/ops/benchmark.ts';
import { devEnvironment, devNames } from '../src/ops/dev.ts';
import { environmentChecks } from '../src/ops/doctor.ts';
import { comparePrints, type Print, rollupCheck } from '../src/ops/fingerprint.ts';
import { findCheckout, reason, resolveContainers, type Shell, type Target } from '../src/ops/installation.ts';
import { isOperation, operate } from '../src/ops/main.ts';
import { clickhouseMigrations, postgresMigrations } from '../src/ops/migrations.ts';
import { backupChecks } from '../src/ops/preflight.ts';
import { type Check, fail, report, reportText, skipped, warn } from '../src/ops/report.ts';
import { normalizeScript, RECEIPT, type Receipt } from '../src/ops/restore.ts';

const root = findCheckout(import.meta.dirname);
const folder = mkdtempSync(join(tmpdir(), 'logbird-ops-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const status = (checks: Check[], id: string) => checks.find((check) => check.id === id)?.status;

const PASSWORD = 'fictional-password-1';
const env = {
  POSTGRES_PASSWORD: PASSWORD,
  CLICKHOUSE_PASSWORD: PASSWORD,
  CLICKHOUSE_QUERY_PASSWORD: 'a'.repeat(64),
  BETTER_AUTH_SECRET: 's'.repeat(40),
  DATABASE_URL: `postgres://logbird:${PASSWORD}@localhost:5432/logbird`,
  CLICKHOUSE_URL: 'http://localhost:8123/another',
  REDIS_URL: 'redis://localhost:6379',
  SMTP_HOST: 'localhost',
};
const envFile = join(folder, 'test.env');
writeFileSync(
  envFile,
  Object.entries(env)
    .map(([name, value]) => `${name}=${value}`)
    .join('\n'),
);
const target: Target = { root, envFile, env, composeFiles: ['/srv/override.yml'], project: 'logbird-prod' };

/** Stands in for docker and git. It answers what the checks before a capture ask, and records every call. */
function installation({ services = 'postgres clickhouse redis', pending = '0', free = 1_000_000 } = {}) {
  const calls: { args: string[]; input: string }[] = [];
  const run: Shell = (_command, args, { input = '' } = {}) => {
    calls.push({ args, input });
    const answer = (out: string) => ({ code: 0, out, error: '' });
    if (args.includes('--quiet')) return answer(`${args.at(-1)}-id\n`);
    if (args.includes('--services')) return answer(services);
    if (args.includes('sh')) return answer(`/dev/sda1 9000000 1 ${free} 1% /var/lib/postgresql/data\n`);
    if (args.includes('psql')) return answer('{"version":"17.5","used":1000,"exists":false}\n');
    if (args.includes('clickhouse-client'))
      return answer(
        `${JSON.stringify({ version: '26.9.1.1', free: '1000000000', used: '1000', exists: 0, disk: '/var/lib/clickhouse/', backups: '', pending, leftovers: [] })}\n`,
      );
    return { code: 1, out: '', error: 'unexpected call' };
  };
  return { calls, run };
}

async function cli(...args: string[]) {
  let out = '';
  let error = '';
  const code = await operate(args, root, { out: (text) => (out += text), error: (text) => (error += text) }, HELP);
  return { code, out, error };
}

describe('command line', () => {
  it('documents every option', () => {
    for (const command of ['dev', 'doctor', 'backup', 'restore', 'preflight', 'benchmark']) {
      expect(isOperation(command)).toBe(true);
      expect(HELP).toContain(`logbird ${command}`);
    }
    expect(isOperation('coverage')).toBe(false);
    expect(isOperation('toString')).toBe(false);
  });

  it.each([
    [['backup', '--into', 'x'], '--into does not apply to logbird backup.'],
    [['restore'], 'Name one backup set'],
    [['restore', 'set', '--env-file', envFile, '--into', 'logbird', '--execute'], '--into must start with logbird_verify_'],
    [['doctor', '--env-file', envFile, '--postgres-container', 'pg'], 'together'],
    [['doctor', '--env-file', join(folder, 'missing.env')], 'does not exist'],
    [['preflight', '--env-file', envFile, '--execute'], 'only reads'],
    [['benchmark', '--execute'], '--execute needs --run'],
    [['benchmark', '--env-file', envFile, '--run', 'ingest-sdk', '--execute'], 'is a load run'],
    [['dev', '--env-file', envFile, '--name', 'Prod; DROP'], '--name may hold'],
  ])('refuses %j', async (args, message) => {
    expect(await cli(...args)).toMatchObject({ code: 2, out: '', error: expect.stringContaining(message) });
  });

  it('needs a checkout', () => {
    expect(() => findCheckout(tmpdir())).toThrow('Run this command in a checkout');
  });

  it('labels every benchmark as unmeasured until it ran, and names scripts that exist', async () => {
    const { code, out } = await cli('benchmark', '--json');
    expect(code).toBe(0);
    const { data, checks } = JSON.parse(out) as { data: { profiles: { status: string }[]; unmeasured: string[] }; checks: Check[] };
    expect(new Set(data.profiles.map((profile) => profile.status))).toEqual(new Set(['unmeasured']));
    expect(new Set(checks.map((check) => check.status))).toEqual(new Set(['skipped']));
    expect(data.unmeasured.length).toBeGreaterThan(0);
    for (const script of PROFILES.flatMap(({ command }) => command.match(/\S+\.ts\b/g) ?? []))
      expect(existsSync(join(root, script)), script).toBe(true);
  });

  it('counts what was not checked', () => {
    expect(reportText(report('doctor', { checks: [warn('a', 'b'), skipped('c', 'd')] }))).toContain('no check failed. 1 not checked.');
    expect(reportText(report('backup', { plan: ['Dump'], checks: [fail('a', 'b')] }))).toContain('1 failed. Nothing was changed.');
  });
});

describe('dev', () => {
  const names = devNames('demo', 4640);

  it('keeps the credentials and replaces every name', () => {
    const changed = devEnvironment(env, names);
    expect(changed).toMatchObject({
      DATABASE_URL: `postgres://logbird:${PASSWORD}@localhost:5432/logbird_dev_demo`,
      CLICKHOUSE_URL: 'http://localhost:8123',
      CLICKHOUSE_DATABASE: 'logbird_dev_demo',
      CLICKHOUSE_QUERY_PASSWORD: '',
      BULLMQ_PREFIX: '{logbird_dev_demo}',
      SMTP_HOST: 'localhost',
    });
  });

  it('refuses a remote database and leaves out a remote mail server', () => {
    for (const name of ['DATABASE_URL', 'CLICKHOUSE_URL', 'REDIS_URL'])
      expect(() => devEnvironment({ ...env, [name]: 'https://db.example.com/logbird' }, names)).toThrow('could be in production');
    expect(devEnvironment({ ...env, SMTP_HOST: 'smtp.example.com', SMTP_PASSWORD: PASSWORD, POSTMARK_SERVER_TOKEN: 'token' }, names)).toMatchObject({
      SMTP_HOST: '',
      SMTP_PASSWORD: '',
      POSTMARK_SERVER_TOKEN: '',
      AUTH_LOG_SIGN_IN_CODES: 'true',
    });
  });
});

describe('doctor', () => {
  it('judges the settings without printing them', () => {
    const open = environmentChecks(
      {
        ...env,
        APP_URL: 'http://audit.example.com',
        AUTH_LOG_SIGN_IN_CODES: 'true',
        CLICKHOUSE_QUERY_PASSWORD: PASSWORD,
        BETTER_AUTH_SECRET: PASSWORD,
      },
      true,
    );
    for (const id of ['APP_URL', 'sign-in codes', 'CLICKHOUSE_QUERY_PASSWORD', 'BETTER_AUTH_SECRET']) expect(status(open, id), id).toBe('fail');
    expect(status(open, 'sign-up')).toBe('warn');
    expect(JSON.stringify(open)).not.toContain(PASSWORD);
    expect(environmentChecks(env, true).filter((check) => check.status !== 'pass')).toEqual([]);
    expect(status(environmentChecks({ ...env, SMTP_HOST: '' }, true), 'sign-in codes')).toBe('fail');
  });

  it('removes credentials and noise from the output of tools', () => {
    const error = `Error: no answer from postgres://me:other@db/x with ${PASSWORD}\n\n401 !== 200\n    at request (smoke.ts:1:1)\n    at next`;
    expect(reason({ code: 1, out: '', error }, env)).toBe('Error: no answer from postgres://[redacted]@db/x with [redacted]\n401 !== 200');
    expect(reason({ code: 1, out: '', error: 'Code: 60. Unknown table\n(query: SELECT secret)' }, env)).toBe('Code: 60. Unknown table');
  });
});

describe('containers', () => {
  it('come from the Compose project of the installation', () => {
    const { calls, run } = installation();
    expect(resolveContainers(target, run)).toEqual({ postgres: 'postgres-id', clickhouse: 'clickhouse-id', named: false });
    expect(calls[0]?.args).toEqual(['compose', '--env-file', envFile, '-p', 'logbird-prod', '-f', '/srv/override.yml', 'ps', '--quiet', 'postgres']);
  });

  it('are refused when there is none, more than one, or it is stopped', () => {
    const answers =
      (out: string): Shell =>
      () => ({ code: 0, out, error: '' });
    expect(() => resolveContainers(target, answers(''))).toThrow('Compose runs 0 postgres containers');
    expect(() => resolveContainers(target, answers('a\nb\n'))).toThrow('Compose runs 2 postgres containers');
    expect(() => resolveContainers({ ...target, postgresContainer: 'pg', clickhouseContainer: 'ch' }, answers('false'))).toThrow('pg is not running');
  });
});

describe('backup', () => {
  const out = join(folder, 'backups');

  it('only reads for a plan, and keeps the password off the command line', () => {
    const { calls, run } = installation();
    const plan = runBackup(target, run, { out, execute: false });
    expect(plan).toMatchObject({ ok: true, executed: false });
    expect(existsSync(out)).toBe(false);
    expect(calls.map((call) => call.input).join('\n')).not.toMatch(/\b(BACKUP|CREATE|DROP|INSERT|DELETE|ALTER)\b/);
    expect(JSON.stringify(calls)).not.toContain(PASSWORD);
  });

  it.each([
    ['writers', { services: 'postgres clickhouse server worker' }],
    ['clickhouse mutations', { pending: '1' }],
    ['disk postgres', { free: 1 }],
  ])('does not start when %s are not ready', (id, state) => {
    const { calls, run } = installation(state);
    const result = runBackup(target, run, { out, execute: true });
    expect(result).toMatchObject({ ok: false, executed: false });
    expect(status(result.checks, id)).toBe('fail');
    expect(calls.some((call) => call.args.includes('pg_dump'))).toBe(false);
    expect(existsSync(out)).toBe(false);
  });
});

const migrations = join(root, 'packages', 'database', 'prisma', 'migrations');
const postgresApplied = readdirSync(migrations)
  .filter((name) => existsSync(join(migrations, name, 'migration.sql')))
  .sort()
  .map((name) => ({
    name,
    state: 'applied' as const,
    checksum: createHash('sha256')
      .update(readFileSync(join(migrations, name, 'migration.sql')))
      .digest('hex'),
  }));
const clickhouseApplied = readdirSync(join(root, 'packages', 'clickhouse', 'migrations')).filter((name) => name.endsWith('.sql'));
const print = (): Print => ({
  postgres: {
    version: '17.5',
    tables: { Project: { columns: ['id'], rows: '2', hash: '11' }, _prisma_migrations: { columns: ['id'], rows: '40', hash: '12' } },
    objects: ['column Project.id text t', 'constraint Project_pkey PRIMARY KEY (id)'],
    migrations: postgresApplied,
  },
  clickhouse: {
    version: '26.9.1.1',
    tables: {
      events: { engine: 'MergeTree', definition: 'a', columns: ['event_id'], rows: '3', hash: '21' },
      entities: { engine: 'SummingMergeTree', definition: 'b', columns: ['kind'], rows: '2', hash: '22' },
    },
    totals: { rawRows: '3', minuteEvents: '3', expectedEntities: '2', actualEntities: '2', expectedAttributes: '1', actualAttributes: '1' },
    migrations: clickhouseApplied,
  },
});
const differences = (change: (copy: Print) => void, migrated = false) => {
  const copy = print();
  change(copy);
  return comparePrints(print(), copy, { migrated })
    .filter((check) => check.status !== 'pass')
    .map(({ id, status: found, detail }) => `${found} ${id}: ${detail}`);
};

describe('comparison', () => {
  it('names what is different', () => {
    expect(differences(() => undefined)).toEqual([]);
    expect(differences((copy) => delete copy.postgres.tables.Project)).toEqual(['fail postgres rows: Different tables or row counts: Project.']);
    expect(differences((copy) => Object.assign(copy.postgres.tables.Project as object, { hash: '0' }))).toEqual([
      'fail postgres rows: Same row counts, different content: Project.',
    ]);
    expect(differences((copy) => copy.postgres.objects.pop())).toEqual(['fail postgres schema: Different or missing: constraint Project_pkey.']);
    expect(differences((copy) => Object.assign(copy.clickhouse.tables.events as object, { hash: '0' }))).toEqual([
      'fail clickhouse rows: Different content, row counts or engines: events.',
    ]);
    expect(differences((copy) => Object.assign(copy.clickhouse.tables.entities as object, { definition: 'c' }))).toEqual([
      'fail clickhouse schema: Different definitions: entities.',
    ]);
  });

  it('lets a migration change values, and never lose rows', () => {
    expect(differences((copy) => Object.assign(copy.postgres.tables.Project as object, { hash: '0' }), true)).toEqual([
      expect.stringMatching(/^warn postgres rows: .*changed values in Project/),
    ]);
    expect(differences((copy) => Object.assign(copy.postgres.tables.Project as object, { rows: '1' }), true)).toEqual([
      expect.stringMatching(/^fail postgres rows/),
    ]);
    expect(differences((copy) => copy.postgres.objects.push('column Project.new text f'), true)).toEqual([]);
  });

  it('fails when derived tables disagree with the events', () => {
    const { clickhouse } = print();
    expect(rollupCheck('totals', clickhouse).status).toBe('pass');
    expect(
      rollupCheck('totals', { ...clickhouse, totals: { ...(clickhouse.totals as NonNullable<typeof clickhouse.totals>), minuteEvents: '2' } }),
    ).toMatchObject({ status: 'fail', detail: expect.stringContaining('events_by_minute') });
    expect(rollupCheck('totals', { ...clickhouse, totals: null }).status).toBe('fail');
  });
});

describe('migrations', () => {
  const state = (list: Print['postgres']['migrations']) => postgresMigrations(root, { migrations: list });
  const [first, ...rest] = postgresApplied;
  if (!first) throw new Error('The checkout has no migrations.');

  it('tells open ones from unsafe ones', () => {
    expect(state(postgresApplied)).toMatchObject({ pending: [], problems: [] });
    expect(state(rest)).toMatchObject({ pending: [first.name], problems: [] });
    expect(state([{ ...first, checksum: 'edited' }, ...rest]).problems).toEqual([`${first.name} was changed after it ran`]);
    expect(state([{ ...first, state: 'failed' }, ...rest]).problems).toEqual([`${first.name} failed and was not resolved`]);
    expect(state([...postgresApplied, { ...first, name: '20990101000000_newer' }]).problems).toEqual([
      '20990101000000_newer is applied and not in this checkout',
    ]);
    expect(clickhouseMigrations(root, { migrations: [...clickhouseApplied.slice(1), '999_newer.sql'] })).toMatchObject({
      pending: [clickhouseApplied[0]],
      problems: ['999_newer.sql is applied and not in this checkout'],
    });
  });

  it('accept a file that Git checked out with other line endings', () => {
    const text = readFileSync(join(migrations, first.name, 'migration.sql'), 'utf8').replaceAll('\r\n', '\n');
    for (const ran of [text, text.replaceAll('\n', '\r\n')])
      expect(state([{ ...first, checksum: createHash('sha256').update(ran).digest('hex') }, ...rest]).problems).toEqual([]);
  });
});

describe('backup set', () => {
  const now = new Date('2026-12-23T12:00:00Z');
  let count = 0;
  function backupSet(change: Partial<Manifest> = {}, receipt?: Partial<Receipt>): string {
    const dir = join(folder, `set-${count++}`);
    mkdirSync(dir);
    const file = (name: string) => {
      writeFileSync(join(dir, name), name);
      return { name, bytes: name.length, sha256: createHash('sha256').update(name).digest('hex') };
    };
    const manifest: Manifest = {
      version: 1,
      id: 'logbird-test',
      createdAt: '2026-12-23T10:00:00Z',
      logbird: { version: '0.6.1', revision: null },
      databases: { postgres: 'logbird', clickhouse: 'logbird' },
      files: { postgres: file('postgres.dump'), clickhouse: file('clickhouse.zip') },
      print: print(),
      notIncluded: [],
      ...change,
    };
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
    if (receipt)
      writeFileSync(
        join(dir, RECEIPT),
        JSON.stringify({
          version: 1,
          manifestSha256: manifestHash(dir),
          verifiedAt: '2026-12-23T11:00:00Z',
          ok: true,
          migrated: null,
          normalized: true,
          engines: {},
          checks: [],
          ...receipt,
        }),
      );
    return dir;
  }
  const appliedNow = [...postgresApplied.map((item) => item.name), ...clickhouseApplied];
  const problems = (dir: string, pending: string[] = [], applied = appliedNow, at = now) =>
    backupChecks(dir, { pending, appliedNow: applied }, at)
      .filter((check) => check.status !== 'pass')
      .map((check) => `${check.status} ${check.id}`);

  it('is a way back only after a restore of exactly these files was compared', () => {
    expect(problems(backupSet())).toEqual(['fail restore proof']);
    expect(problems(backupSet({}, {}))).toEqual([]);
    expect(problems(backupSet({}, { ok: false }))).toEqual(['fail restore proof']);
    expect(problems(backupSet({}, { manifestSha256: 'of another set' }))).toEqual(['fail restore proof']);
    const damaged = backupSet({}, {});
    writeFileSync(join(damaged, 'clickhouse.zip'), 'clickhouse.zap');
    expect(problems(damaged)).toEqual(['fail file clickhouse.zip']);
  });

  it('needs a rehearsal of the open migrations, the current schema and a recent capture', () => {
    expect(problems(backupSet({}, {}), ['new.sql'])).toEqual(['fail rehearsal']);
    expect(problems(backupSet({}, { migrated: ['new.sql'] }), ['new.sql'])).toEqual([]);
    expect(problems(backupSet({}, { normalized: false }))).toEqual(['warn normalization']);
    expect(problems(backupSet({}, {}), [], [...appliedNow, 'later.sql'])).toEqual(['fail backup schema']);
    expect(problems(backupSet({}, {}), [], appliedNow, new Date('2026-12-26T12:00:00Z'))).toEqual(['warn backup age']);
  });

  it('is refused when it is incomplete or carries SQL', () => {
    expect(() => readSet(folder)).toThrow('is not a backup set');
    expect(() => readSet(backupSet({ databases: { postgres: 'logbird', clickhouse: 'logbird AS x; DROP DATABASE logbird' } }))).toThrow(
      'A database name may hold',
    );
    expect(() => readSet(backupSet({ version: 2 as 1 }))).toThrow('is not a backup manifest');
  });
});

describe('normalization', () => {
  it('names the copy only', () => {
    const sql = normalizeScript(root, 'logbird_verify_test');
    expect(sql).toContain('TRUNCATE TABLE logbird_verify_test.events;');
    expect(sql.replace(/--.*/g, '')).not.toMatch(/\blogbird\b/);
  });

  it('does not run a script it cannot retarget', () => {
    mkdirSync(join(folder, 'changed', 'scripts'), { recursive: true });
    writeFileSync(join(folder, 'changed', 'scripts', 'clickhouse-restore-normalize.sql'), 'TRUNCATE TABLE `logbird`.events;');
    expect(() => normalizeScript(join(folder, 'changed'), 'logbird_verify_test')).toThrow('does not know');
  });
});
