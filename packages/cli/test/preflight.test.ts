import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { type Manifest, manifestHash } from '../src/ops/backup.ts';
import { printStores } from '../src/ops/fingerprint.ts';
import { findCheckout, resolveContainers, type Shell, type Target } from '../src/ops/installation.ts';
import { runPreflight } from '../src/ops/preflight.ts';
import { type Check, pass, skipped } from '../src/ops/report.ts';
import { RECEIPT } from '../src/ops/restore.ts';
import { openStores } from '../src/ops/stores.ts';
import { copyCheckout, FOLDERS, RUNNERS } from './checkout.ts';

const folder = mkdtempSync(join(tmpdir(), 'logbird-preflight-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const NORMALIZE = 'scripts/clickhouse-restore-normalize.sql';
const source = findCheckout(import.meta.dirname);
const postgresNames = readdirSync(join(source, FOLDERS.postgres))
  .filter((name) => existsSync(join(source, FOLDERS.postgres, name, 'migration.sql')))
  .sort();
const clickhouseNames = readdirSync(join(source, FOLDERS.clickhouse)).filter((name) => name.endsWith('.sql'));
const OPEN = { postgres: postgresNames.at(-1) as string, clickhouse: clickhouseNames.sort().at(-1) as string };
const OPEN_FILES = [
  `${FOLDERS.postgres}/${OPEN.postgres}/migration.sql`,
  ...RUNNERS.postgres,
  `${FOLDERS.clickhouse}/${OPEN.clickhouse}`,
  ...RUNNERS.clickhouse,
];

/** The files of a checkout that preflight reads, so that a test can change them. */
let root: string;
let count = 0;
beforeEach(() => {
  root = join(folder, `checkout-${count++}`);
  copyCheckout(source, root);
});
const change = (path: string) => writeFileSync(join(root, path), `${readFileSync(join(root, path), 'utf8')}\n-- changed\n`);

interface Installation {
  /** Identifies the two stores. */
  cluster: string;
  uuid: string;
  /** Checksums of the content. */
  projects: string;
  events: string;
  extraTable?: string;
  open: boolean;
  running?: string;
  postgresVersion?: string;
}
const HOTELS: Installation = { cluster: '7000000000000000001', uuid: 'server-1/database-1', projects: '11', events: '21', open: true };

/** Stands in for docker, with the answers of one installation. Reads only. */
function docker(it: Installation): Shell {
  const applied = {
    postgres: postgresNames.filter((name) => !it.open || name !== OPEN.postgres),
    clickhouse: clickhouseNames.filter((name) => !it.open || name !== OPEN.clickhouse),
  };
  const version = it.postgresVersion ?? '17.5';
  const tables = ['Project', '_prisma_migrations'];
  const lines = (...values: unknown[]) => values.map((value) => JSON.stringify(value)).join('\n');
  const answer = (args: string[], sql: string): string => {
    if (args.includes('--quiet')) return `${args.at(-1)}-id`;
    if (args.includes('--services')) return `postgres clickhouse redis ${it.running ?? ''}`;
    if (args.includes('sh')) return '/dev/sda1 9000000 1 90000000 1% /data';
    if (args.includes('psql')) {
      if (sql.includes('pg_database_size'))
        return `${lines({ version, used: 1000, exists: false, oid: '16384' })}${sql.includes('pg_control_system') ? `\n${it.cluster}` : ''}`;
      if (sql.includes('WITH tables'))
        return lines({ version, objects: ['column Project.id text t'], tables: Object.fromEntries(tables.map((name) => [name, ['id']])) });
      return lines(
        { name: 'Project', rows: '2', hash: it.projects },
        { name: '_prisma_migrations', rows: String(applied.postgres.length), hash: '12' },
        {
          migrations: applied.postgres.map((name) => ({
            name,
            state: 'applied',
            checksum: sha256(readFileSync(join(source, FOLDERS.postgres, name, 'migration.sql'), 'utf8')),
          })),
        },
      );
    }
    if (sql.includes('unreserved_space'))
      return lines({
        version: '26.9.1.1',
        free: '9000000000',
        used: '1000',
        exists: 0,
        disk: '/d/',
        backups: '',
        pending: '0',
        leftovers: [],
        id: it.uuid,
      });
    const names = ['events', 'events_by_minute', 'entities', 'attribute_keys', 'migrations', ...(it.extraTable ? [it.extraTable] : [])];
    if (sql.includes('create_table_query AS query'))
      return lines(
        ...names.map((name) => ({
          name,
          engine: name === 'events' ? 'ReplacingMergeTree' : 'MergeTree',
          query: `CREATE TABLE logbird.${name}`,
          columns: ['id'],
        })),
      );
    return lines(
      { version: '26.9.1.1' },
      // A checksum only for a table whose checksum was asked for.
      ...names.map((name) => ({
        name,
        rows: '3',
        hash: new RegExp(`'${name}' AS name, .*cityHash64`).test(sql) ? (name === 'events' ? it.events : '22') : '',
      })),
      { migrations: applied.clickhouse },
      { rawRows: '3', minuteEvents: '3', expectedEntities: '2', actualEntities: '2', expectedAttributes: '1', actualAttributes: '1' },
    );
  };
  return (_command, args, { input = '' } = {}) => ({ code: 0, out: answer(args, input), error: '' });
}
const target = (): Target => ({ root, envFile: '.env', env: {}, composeFiles: [] });

/** What a restore of the set found, as `logbird restore --normalize --migrate --execute` writes it. */
const COMPARED: Check[] = [
  ...['isolation', 'postgres rows', 'postgres schema', 'clickhouse rows', 'clickhouse schema', 'restored totals', 'normalization', 'migrations'],
  ...['migrated postgres rows', 'migrated clickhouse rows', 'migrated totals', 'migrated postgres', 'migrated clickhouse'],
].map((id) => pass(id, 'Compared.'));
const receiptOf = (dir: string): Record<string, unknown> => ({
  version: 1,
  manifestSha256: manifestHash(dir),
  verifiedAt: '2026-12-23T11:00:00.000Z',
  ok: true,
  normalization: sha256(readFileSync(join(root, NORMALIZE), 'utf8')),
  rehearsed: Object.fromEntries(OPEN_FILES.map((file) => [file, sha256(readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n'))])),
  engines: { postgres: '17.5', clickhouse: '26.9.1.1' },
  checks: COMPARED,
});

function backupSet(of: Installation, receipt: Record<string, unknown> = {}, manifest: Partial<Manifest> = {}): string {
  const dir = join(folder, `set-${count++}`);
  mkdirSync(dir);
  const file = (name: string) => {
    writeFileSync(join(dir, name), name);
    return { name, bytes: name.length, sha256: sha256(name) };
  };
  const run = docker(of);
  const content = {
    version: 1,
    id: 'logbird-test',
    createdAt: '2026-12-23T10:00:00.000Z',
    logbird: { version: '0.6.1', revision: null },
    source: { postgres: `${of.cluster}/16384`, clickhouse: of.uuid },
    databases: { postgres: 'logbird', clickhouse: 'logbird' },
    files: { postgres: file('postgres.dump'), clickhouse: file('clickhouse.zip') },
    print: printStores(openStores(target(), resolveContainers(target(), run), run)),
    notIncluded: [],
    ...manifest,
  };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(content));
  writeFileSync(join(dir, RECEIPT), JSON.stringify({ ...receiptOf(dir), ...receipt }));
  return dir;
}
const preflight = (set: string, live: Installation = HOTELS) => runPreflight(target(), docker(live), { set });
const problems = (set: string, live?: Installation) =>
  preflight(set, live)
    .checks.filter((check) => check.status !== 'pass')
    .map((check) => `${check.status} ${check.id}`);
const detail = (set: string, id: string, live?: Installation) => preflight(set, live).checks.find((check) => check.id === id)?.detail;

describe('a proven backup', () => {
  it('passes for the installation it was taken from', () => {
    const set = backupSet(HOTELS);
    expect(problems(set)).toEqual([]);
    expect(preflight(set).ok).toBe(true);
  });

  it('is no way back for another installation with the same migrations', () => {
    const other: Installation = { ...HOTELS, cluster: '7000000000000000002', uuid: 'server-2/database-2', projects: '91', events: '92' };
    const set = backupSet(other);
    expect(problems(set)).toEqual(['fail backup source', 'skipped current data']);
    expect(detail(set, 'backup source')).toContain('another Postgres database and another ClickHouse database');
  });

  it.each([
    ['Postgres', { cluster: '7000000000000000002' }],
    ['ClickHouse', { uuid: 'server-2/database-2' }],
  ])('is no way back when only %s is another one, also with equal content', (store, change) => {
    const set = backupSet({ ...HOTELS, ...change });
    expect(problems(set)).toEqual(['fail backup source', 'skipped current data']);
    expect(detail(set, 'backup source')).toContain(`from another ${store} database.`);
  });

  it('is stale after any write since the capture, and says where', () => {
    const set = backupSet(HOTELS);
    expect(problems(set, { ...HOTELS, events: '29' })).toEqual(['fail current data']);
    expect(detail(set, 'current data', { ...HOTELS, events: '29' })).toMatch(/since 2026-12-23T10:00:00.000Z.*clickhouse rows.*events/);
    expect(problems(set, { ...HOTELS, projects: '19' })).toEqual(['fail current data']);
    expect(problems(set, { ...HOTELS, extraTable: 'imported' })).toEqual(['fail current data']);
  });

  it('is not final while a writer runs', () => {
    expect(problems(backupSet(HOTELS), { ...HOTELS, running: 'worker' })).toEqual(['fail writers']);
  });

  it('needs a source on record', () => {
    expect(problems(backupSet(HOTELS, {}, { source: undefined } as Partial<Manifest>))).toEqual(['fail backup source', 'skipped current data']);
  });
});

describe('a rehearsal', () => {
  it.each(OPEN_FILES)('does not cover a later change of %s', (file) => {
    const set = backupSet(HOTELS);
    change(file);
    expect(problems(set)).toEqual(['fail rehearsal']);
    expect(detail(set, 'rehearsal')).toContain(file);
  });

  it('does not cover a migration that was added or removed later', () => {
    const set = backupSet(HOTELS);
    writeFileSync(join(root, FOLDERS.clickhouse, '999_later.sql'), 'SELECT 1;');
    expect(problems(set)).toEqual(['fail rehearsal']);
    rmSync(join(root, FOLDERS.clickhouse, '999_later.sql'));
    rmSync(join(root, FOLDERS.clickhouse, OPEN.clickhouse));
    expect(problems(set)).toEqual(['fail rehearsal']);
  });

  it('is accepted from a checkout with other line endings', () => {
    const set = backupSet(HOTELS);
    const file = join(root, OPEN_FILES[0] as string);
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll('\r\n', '\n').replaceAll('\n', '\r\n'));
    expect(problems(set)).toEqual([]);
  });

  it('is not needed when no migration is open, and the runner may change', () => {
    const current = { ...HOTELS, open: false };
    const set = backupSet(current, { rehearsed: null, checks: COMPARED.filter((check) => !check.id.startsWith('migrat')) });
    change('packages/clickhouse/src/migrations.ts');
    expect(problems(set, current)).toEqual([]);
  });

  it('may have run on other servers, and says so when their versions differ', () => {
    expect(problems(backupSet(HOTELS, { engines: { postgres: '18.1', clickhouse: '26.9.7.7' } }))).toEqual(['warn restore servers']);
    const checks = COMPARED.map((check) => (check.id === 'postgres schema' ? skipped(check.id, 'Not compared.') : check));
    expect(problems(backupSet(HOTELS, { engines: { postgres: '18.1', clickhouse: '26.9.1.1' }, checks }))).toEqual(['warn restore servers']);
  });
});

describe('a receipt', () => {
  it.each([
    ['of a failed restore', { ok: false }],
    ['of other files', { manifestSha256: 'other' }],
    ['without its checks', { checks: undefined }],
    ['without a comparison of the events', { checks: COMPARED.filter((check) => check.id !== 'clickhouse rows') }],
    [
      'with a comparison that was skipped',
      { checks: COMPARED.map((check) => (check.id === 'postgres rows' ? skipped(check.id, 'Not compared.') : check)) },
    ],
    ['that contradicts itself', { checks: [...COMPARED, { id: 'x', status: 'fail', detail: 'x' }] }],
    ['without the versions of its servers', { engines: {} }],
  ])('%s proves nothing', (_name, receipt) => {
    expect(problems(backupSet(HOTELS, receipt))).toEqual(['fail restore proof']);
  });

  it('needs the normalization of this checkout', () => {
    expect(problems(backupSet(HOTELS, { normalization: null }))).toEqual(['fail normalization']);
    const set = backupSet(HOTELS);
    change(NORMALIZE);
    expect(problems(set)).toEqual(['fail normalization']);
  });

  it('that only names the migrations does not prove a rehearsal', () => {
    const named = { normalized: true, normalization: undefined, rehearsed: undefined, migrated: [OPEN.postgres, OPEN.clickhouse] };
    expect(problems(backupSet(HOTELS, named))).toEqual(['fail normalization', 'fail rehearsal']);
    expect(problems(backupSet(HOTELS, { checks: COMPARED.filter((check) => check.id !== 'migrated totals') }))).toEqual(['fail rehearsal']);
  });
});
