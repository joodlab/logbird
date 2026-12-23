import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Manifest, runBackup } from '../src/ops/backup.ts';
import { clickhouseHttp, onPostgres, withDatabase } from '../src/ops/direct.ts';
import { findCheckout, readEnvironment, type Shell, shell, type Target } from '../src/ops/installation.ts';
import { runPreflight } from '../src/ops/preflight.ts';
import type { OpsReport } from '../src/ops/report.ts';
import { migrationCommands, RECEIPT, type Receipt, runRestore } from '../src/ops/restore.ts';
import { copyCheckout, FOLDERS } from './checkout.ts';

/**
 * Backs up, damages and restores a small fictional installation on real Postgres and ClickHouse servers.
 * Set LOGBIRD_CLI_TEST_ENV to an environment file whose DATABASE_URL and CLICKHOUSE_URL reach them from here, and
 * LOGBIRD_CLI_TEST_POSTGRES and LOGBIRD_CLI_TEST_CLICKHOUSE to the names of their containers.
 * It creates one database in each, named logbird_cli_test_<random>, and drops only what it created.
 */
const { LOGBIRD_CLI_TEST_ENV: file, LOGBIRD_CLI_TEST_POSTGRES: postgresContainer, LOGBIRD_CLI_TEST_CLICKHOUSE: clickhouseContainer } = process.env;
const OPEN = ['20261214160000_webhook_destination_revision', '013_event_enrichment.sql'];
const EVENTS = 40;

describe.skipIf(!file || !postgresContainer || !clickhouseContainer)('backup, restore and preflight', { timeout: 400_000 }, () => {
  const name = `logbird_cli_test_${randomBytes(4).toString('hex')}`;
  const root = findCheckout(import.meta.dirname);
  const out = mkdtempSync(join(tmpdir(), 'logbird-ops-'));
  let shared: Target['env'];
  let target: Target;
  let set: string;
  const clickhouse = (sql: string) => clickhouseHttp(shared, sql);
  const failures = (report: OpsReport) => report.checks.filter((check) => check.status === 'fail').map((check) => check.id);
  const insert = (from: number, count: number) =>
    clickhouse(`INSERT INTO ${name}.events (project_id, event_id, timestamp, action, actor_type, actor_id, target_types, target_ids, target_names, attributes)
      SELECT 'prj_fictional', 'evt_' || toString(number), now64(3) - number, 'booking.created', 'user', 'usr_' || toString(number % 5),
        ['booking'], ['bkg_' || toString(number)], [''], map('room', toString(number)) FROM numbers(${from}, ${count})`);
  const copies = async () => {
    const mine = "LIKE 'logbird_verify_%'";
    const { rows } = await onPostgres(root, shared.DATABASE_URL as string, (client) =>
      client.query<{ datname: string }>(`SELECT datname FROM pg_database WHERE datname ${mine}`),
    );
    return [...rows.map((row) => row.datname), await clickhouse(`SELECT name FROM system.databases WHERE name ${mine}`)].filter(Boolean).sort();
  };

  beforeAll(async () => {
    shared = readEnvironment(file as string);
    const env = {
      ...shared,
      DATABASE_URL: withDatabase(shared.DATABASE_URL as string, name),
      DIRECT_URL: '',
      CLICKHOUSE_URL: new URL(shared.CLICKHOUSE_URL as string).origin,
      CLICKHOUSE_DATABASE: name,
    };
    target = {
      root,
      envFile: file as string,
      env,
      composeFiles: [],
      postgresContainer: postgresContainer as string,
      clickhouseContainer: clickhouseContainer as string,
    };
    await onPostgres(root, shared.DATABASE_URL as string, (client) => client.query(`CREATE DATABASE ${name}`));
    await clickhouse(`CREATE DATABASE ${name}`);
    for (const { args, cwd } of migrationCommands(root)) expect(shell(process.execPath, args, { cwd, env })).toMatchObject({ code: 0 });
    await onPostgres(root, env.DATABASE_URL, async (client) => {
      await client.query(
        `INSERT INTO organization (id, name, slug, "createdAt") VALUES ('org_fictional', 'Fictional Hotels', 'fictional-hotels', now())`,
      );
      await client.query(
        `INSERT INTO "Project" (id, "organizationId", name, slug, "updatedAt") VALUES ('prj_fictional', 'org_fictional', 'Bookings', 'bookings', now())`,
      );
      // Back to the release before the two newest schema changes, so that an upgrade has something to run.
      await client.query('DROP TRIGGER webhook_destination_revision ON "WebhookEndpoint"');
      await client.query('DROP FUNCTION bump_webhook_destination_revision');
      await client.query('ALTER TABLE "WebhookEndpoint" DROP COLUMN "destinationRevision"');
      await client.query('DELETE FROM "_prisma_migrations" WHERE migration_name = $1', [OPEN[0]]);
    });
    const added = [
      'client_browser',
      'client_browser_version',
      'client_os',
      'client_os_version',
      'client_device',
      'geo_country',
      'geo_region',
      'geo_city',
    ];
    await clickhouse(`ALTER TABLE ${name}.events ${added.map((column) => `DROP COLUMN ${column}`).join(', ')} SETTINGS mutations_sync = 2`);
    await clickhouse(`DELETE FROM ${name}.migrations WHERE name = '${OPEN[1]}'`);
    await insert(0, EVENTS);
  }, 300_000);

  afterAll(async () => {
    rmSync(out, { recursive: true, force: true });
    await onPostgres(root, shared.DATABASE_URL as string, (client) => client.query(`DROP DATABASE IF EXISTS ${name}`));
    await clickhouse(`DROP DATABASE IF EXISTS ${name} SYNC`);
  }, 60_000);

  it('plans a backup without writing', () => {
    const report = runBackup(target, shell, { out: join(out, 'sets'), execute: false });
    expect(report).toMatchObject({ ok: true, executed: false });
    expect(existsSync(join(out, 'sets'))).toBe(false);
  });

  it('discards a backup when a writer was active', async () => {
    const writer: Shell = (command, args, options) => {
      const result = shell(command, args, options);
      if (args.includes('pg_dump'))
        shell(
          'docker',
          [
            'exec',
            '-i',
            postgresContainer as string,
            'psql',
            '-q',
            '-U',
            decodeURIComponent(new URL(target.env.DATABASE_URL as string).username),
            '-d',
            name,
          ],
          {
            input: `UPDATE "Project" SET description = 'changed during the capture';`,
          },
        );
      return result;
    };
    const report = runBackup(target, writer, { out, execute: true });
    expect(failures(report)).toEqual(['unchanged source']);
    expect(report.checks.at(-1)?.detail).toContain('postgres rows');
    expect(readdirSync(out)).toEqual([]);
  });

  it('proves a set, with the open migrations, on a copy that it drops', async () => {
    const before = await copies();
    const backup = runBackup(target, shell, { out, execute: true });
    expect(failures(backup)).toEqual([]);
    set = (backup.data as { set: string }).set;
    expect(runPreflight(target, shell, { set }).checks).toContainEqual(expect.objectContaining({ id: 'restore proof', status: 'fail' }));

    const restore = await runRestore(target, shell, set, { normalize: true, migrate: true, keep: false, execute: true });
    expect(failures(restore)).toEqual([]);
    expect(restore.checks).toContainEqual(expect.objectContaining({ id: 'migrations', detail: `Ran on the copy: ${OPEN.join(', ')}.` }));
    expect(restore.checks).toContainEqual(expect.objectContaining({ id: 'matched stores', status: 'pass' }));
    expect(await copies()).toEqual(before);

    const preflight = runPreflight(target, shell, { set });
    expect(failures(preflight)).toEqual([]);
    expect(preflight.checks).toContainEqual(
      expect.objectContaining({ id: 'rehearsal', detail: 'Exactly the open migrations of this checkout ran on the copy.' }),
    );
    expect(preflight.checks).toContainEqual(expect.objectContaining({ id: 'current data', status: 'pass' }));
  });

  it('does not take the rehearsal for a migration that was changed after it', () => {
    const changed = join(out, 'checkout');
    copyCheckout(root, changed);
    const migration = `${FOLDERS.clickhouse}/${OPEN[1]}`;
    writeFileSync(
      join(changed, migration),
      `${readFileSync(join(changed, migration), 'utf8')}\nALTER TABLE events ADD COLUMN IF NOT EXISTS late String;\n`,
    );
    const report = runPreflight({ ...target, root: changed }, shell, { set });
    expect(failures(report)).toEqual(['rehearsal']);
    expect(report.checks.find((check) => check.id === 'rehearsal')?.detail).toBe(`Not what ran on the copy: ${migration}.`);
  });

  it('refuses a database that exists, and damaged files, before it writes', async () => {
    const taken = `logbird_verify_${name.slice(-8)}`;
    await onPostgres(root, shared.DATABASE_URL as string, (client) => client.query(`CREATE DATABASE ${taken}`));
    try {
      const damaged = join(out, 'damaged');
      cpSync(set, damaged, { recursive: true });
      const archive = readFileSync(join(damaged, 'clickhouse.zip'));
      archive[100] = (archive[100] as number) ^ 1;
      writeFileSync(join(damaged, 'clickhouse.zip'), archive);
      const report = await runRestore(target, shell, damaged, { into: taken, normalize: false, migrate: false, keep: false, execute: true });
      expect(report.executed).toBe(false);
      expect(failures(report)).toEqual(['file clickhouse.zip', 'destination']);
      expect(await copies()).toContain(taken);
    } finally {
      await onPostgres(root, shared.DATABASE_URL as string, (client) => client.query(`DROP DATABASE ${taken}`));
    }
  });

  it('fails when both restores succeed and the data is not what was captured, and proves nothing for another installation', async () => {
    const other = join(out, 'other');
    cpSync(set, other, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(other, 'manifest.json'), 'utf8')) as Manifest;
    const events = manifest.print.clickhouse.tables.events as { rows: string };
    events.rows = String(EVENTS + 1);
    (manifest.print.postgres.tables.Project as { hash: string }).hash = 'another';
    writeFileSync(join(other, 'manifest.json'), JSON.stringify(manifest));
    const before = await copies();
    const copy = `logbird_verify_kept_${name.slice(-8)}`;
    const report = await runRestore(target, shell, other, { into: copy, normalize: false, migrate: true, keep: true, execute: true });
    expect(failures(report)).toEqual(['postgres rows', 'clickhouse rows']);
    expect(report.checks).toContainEqual(expect.objectContaining({ id: 'migrations', status: 'skipped' }));
    expect(JSON.parse(readFileSync(join(other, RECEIPT), 'utf8')) as Receipt).toMatchObject({ ok: false, rehearsed: null });
    try {
      // The kept copy is a separate installation with the same migrations and content.
      const env = { ...target.env, DATABASE_URL: withDatabase(target.env.DATABASE_URL as string, copy), CLICKHOUSE_DATABASE: copy };
      const wrong = runPreflight({ ...target, env }, shell, { set });
      expect(failures(wrong)).toEqual(['backup source']);
      expect(wrong.checks).toContainEqual(expect.objectContaining({ id: 'rehearsal', status: 'pass' }));
    } finally {
      await onPostgres(root, shared.DATABASE_URL as string, (client) => client.query(`DROP DATABASE IF EXISTS ${copy}`));
      await clickhouse(`DROP DATABASE IF EXISTS ${copy} SYNC`);
    }
    expect(await copies()).toEqual(before);
  });

  it('is stale after one more event', async () => {
    await insert(EVENTS, 1);
    const report = runPreflight(target, shell, { set });
    expect(failures(report)).toEqual(['current data']);
    expect(report.checks.find((check) => check.id === 'current data')?.detail).toMatch(/clickhouse rows: .*events/);
  });
});
