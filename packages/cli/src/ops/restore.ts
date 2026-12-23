import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CliError } from '../files.ts';
import { archiveLocation, FILES, manifestHash, readSet } from './backup.ts';
import { clickhouseHttp, onPostgres, withDatabase } from './direct.ts';
import { comparePrints, major, printClickHouse, printStores, rollupCheck } from './fingerprint.ts';
import { checkoutVersion, reason, resolveContainers, type Shell, type Target } from './installation.ts';
import { changedFiles, clickhouseMigrations, hashText, openFiles, postgresMigrations } from './migrations.ts';
import { type Check, fail, type OpsReport, pass, report, skipped, warn } from './report.ts';
import { type Facts, facts, literal, openStores, size, type Stores } from './stores.ts';

/** Only names with this prefix are ever created or dropped here. */
const COPY = /^logbird_verify_[a-z0-9_]{1,40}$/;
export const RECEIPT = 'verification.json';

export interface Receipt {
  version: 1;
  manifestSha256: string;
  verifiedAt: string;
  ok: boolean;
  /** SHA-256 of the normalization script that ran on the copy, or null. */
  normalization: string | null;
  /** The open migrations that ran on the copy and the code that ran them, with their SHA-256. Null when that was not rehearsed. */
  rehearsed: Record<string, string> | null;
  engines: { postgres: string; clickhouse: string };
  checks: Check[];
}

export interface RestoreOptions {
  into?: string;
  normalize: boolean;
  migrate: boolean;
  keep: boolean;
  execute: boolean;
}

const release = (version: string): number[] => version.split('.').map(Number);
const older = (version: string, than: string): boolean => {
  const [a = 0, b = 0] = release(version);
  const [c = 0, d = 0] = release(than);
  return a < c || (a === c && b < d);
};

/** The two databases must not exist. A name that is taken is never reused, whatever is in it. */
function destinationCheck({ postgres, clickhouse }: Facts, name: string): Check {
  const taken = [...(postgres.exists ? ['Postgres'] : []), ...(clickhouse.exists ? ['ClickHouse'] : [])];
  return taken.length
    ? fail(
        'destination',
        `${name} already exists in ${taken.join(' and ')}.`,
        'Leave out --into to use a new name. An existing database is never written to.',
      )
    : pass('destination', `${name} exists in neither store, so this run creates it.`);
}

/** A view that still names another database would write there on the next insert. */
function isolationCheck(stores: Stores, name: string): Check {
  const outside = stores.clickhouse(
    `SELECT DISTINCT name FROM (
       SELECT name, arrayJoin(extractAll(create_table_query, '(?:TO|FROM|JOIN)\\\\s+\`?([A-Za-z0-9_]+)\`?\\\\.')) AS other
       FROM system.tables WHERE database = ${literal(name)} AND engine = 'MaterializedView'
     ) WHERE other != ${literal(name)} ORDER BY name`,
    'default',
  );
  return outside
    ? fail('isolation', `Views in the copy refer to another database: ${outside.replaceAll('\n', ', ')}.`)
    : pass('isolation', 'Every view in the copy reads and writes inside the copy.');
}

/** Events whose project Postgres does not know, which a mismatched pair of backups would show. */
function projectsCheck(stores: Stores, name: string): Check {
  const known = new Set(stores.postgres(`SELECT id FROM "Project" UNION SELECT 'ws:' || id FROM organization`, name).split('\n').filter(Boolean));
  const unknown = stores
    .clickhouse('SELECT DISTINCT project_id FROM events FORMAT TSVRaw', name)
    .split('\n')
    .filter((id) => id && !known.has(id));
  return unknown.length
    ? warn(
        'matched stores',
        `${unknown.length} projects have events and no row in Postgres.`,
        'Deleted projects can leave this for a while. If you do not expect it, the two backups may be from different moments.',
      )
    : pass('matched stores', 'Every project with events exists in Postgres.');
}

export const NORMALIZE = 'scripts/clickhouse-restore-normalize.sql';
/** The runbook's script, on the copy. It names the database `logbird` throughout, as restore-lateness.integration.test.ts notes. */
export function normalizeScript(root: string, name: string): string {
  const sql = readFileSync(join(root, NORMALIZE), 'utf8').replaceAll('logbird.', `${name}.`).replaceAll("database='logbird'", `database='${name}'`);
  // It truncates tables, so a reference that this did not rewrite must never run.
  if (/\blogbird\b/.test(sql.replace(/--.*/g, ''))) throw new CliError(`${NORMALIZE} names its database in a way this command does not know.`);
  return sql;
}
function normalize(target: Target, stores: Stores, name: string): void {
  stores.clickhouse(normalizeScript(target.root, name), name);
  stores.clickhouse('DROP TABLE events_restore_staging SYNC', name);
}

/** Proves that the URLs reach the databases this run created, because Prisma would create a missing one elsewhere. */
async function reachCheck(target: Target, stores: Stores, name: string): Promise<Check> {
  const { env, root } = target;
  const fix =
    'Bundled Compose databases are not published. Restore the set on separate servers whose ports are published on this machine, and name those with --env-file and their containers.';
  try {
    const identity = `SELECT oid || ':' || extract(epoch FROM pg_postmaster_start_time()) AS id FROM pg_database WHERE datname = '${name}'`;
    const uuid = `SELECT uuid FROM system.databases WHERE name = ${literal(name)}`;
    const [found] = await onPostgres(
      root,
      withDatabase(env.DATABASE_URL ?? '', name),
      async (client) => (await client.query<{ id: string }>(identity)).rows,
    );
    const same = found?.id === stores.postgres(identity, 'postgres') && (await clickhouseHttp(env, uuid)) === stores.clickhouse(uuid, 'default');
    return same
      ? pass('reachable copy', 'DATABASE_URL and CLICKHOUSE_URL reach the copy.')
      : fail('reachable copy', 'DATABASE_URL or CLICKHOUSE_URL reaches a different server.', fix);
  } catch {
    return fail('reachable copy', 'DATABASE_URL and CLICKHOUSE_URL do not both reach the copy from here.', fix);
  }
}

function migrateCopy(target: Target, run: Shell, name: string, open: string[]): Check {
  const env = {
    ...target.env,
    DATABASE_URL: withDatabase(target.env.DATABASE_URL as string, name),
    CLICKHOUSE_URL: new URL(target.env.CLICKHOUSE_URL as string).origin,
    CLICKHOUSE_DATABASE: name,
  };
  // The two steps of the migrate role. Its third, the query user, changes access to the database `logbird` and is left out.
  for (const { args, cwd } of migrationCommands(target.root)) {
    const result = run(process.execPath, args, { cwd, env });
    if (result.code !== 0)
      return fail(
        'migrations',
        `They stopped on the copy: ${reason(result, target.env)}`,
        'Do not upgrade. Report the failed migration with the versions from this report.',
      );
  }
  return pass(
    'migrations',
    open.length ? `Ran on the copy: ${open.join(', ')}.` : 'The migrate commands ran, and the copy already had every migration of this checkout.',
  );
}
export const migrationCommands = (root: string): { args: string[]; cwd: string }[] => [
  { args: [join(root, 'node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy'], cwd: join(root, 'packages', 'database') },
  { args: ['--import', 'tsx', 'scripts/migrate.ts'], cwd: join(root, 'packages', 'clickhouse') },
];

export async function runRestore(target: Target, run: Shell, set: string, options: RestoreOptions): Promise<OpsReport> {
  const name = options.into ?? `logbird_verify_${randomBytes(4).toString('hex')}`;
  if (!COPY.test(name))
    throw new CliError(
      '--into must start with logbird_verify_ and hold lowercase letters, digits and underscores. Restore never writes to an installation’s own database.',
    );
  const { manifest, checks } = readSet(set);
  const stores = openStores(target, resolveContainers(target, run), run);
  const { print } = manifest;
  const servers = facts(stores, name);
  const engines = { postgres: servers.postgres.version, clickhouse: servers.clickhouse.version };
  checks.push(destinationCheck(servers, name));
  checks.push(
    major(engines.postgres) < major(print.postgres.version) || older(engines.clickhouse, print.clickhouse.version)
      ? fail(
          'versions',
          `The set is from Postgres ${print.postgres.version} and ClickHouse ${print.clickhouse.version}. This is ${engines.postgres} and ${engines.clickhouse}, which is older.`,
          'Restore into the same or newer versions.',
        )
      : pass(
          'versions',
          `Postgres ${engines.postgres} and ClickHouse ${engines.clickhouse} can read a set from ${print.postgres.version} and ${print.clickhouse.version}.`,
        ),
  );
  // The archive, the restored parts and, for the normalization, a second copy of them.
  const factor = options.normalize ? 4 : 2;
  for (const service of ['postgres', 'clickhouse'] as const) {
    const { free } = servers[service];
    // A dump is compressed, so a database can need several times its size.
    const needed = manifest.files[service].bytes * (service === 'postgres' ? 10 : factor);
    checks.push(
      free > needed
        ? pass(`disk ${service}`, `${size(free)} free, and the copy can need ${size(needed)}.`)
        : fail(`disk ${service}`, `${size(free)} free, and the copy can need ${size(needed)}.`),
    );
  }
  const plan = [
    `Create ${name} in Postgres and in ClickHouse, and restore the set into it.`,
    'Compare every table with the counts and checksums taken at capture, and the derived tables with the raw events.',
    ...(options.normalize ? [`Run ${NORMALIZE} on the copy, and compare again.`] : []),
    ...(options.migrate ? [`Run the migrations of Logbird ${checkoutVersion(target.root)} on the copy, and compare again.`] : []),
    options.keep ? `Keep ${name} for you to inspect.` : `Drop ${name}, which this run created.`,
    `Write the result to ${join(set, RECEIPT)}.`,
  ];
  if (!options.execute || checks.some((check) => check.status === 'fail')) return report('restore', { plan, checks });

  const failed = () => checks.some((check) => check.status === 'fail');
  const dump = `/tmp/${name}.pg.dump`;
  const archive = archiveLocation(servers.clickhouse, `${name}.zip`);
  const created: ('postgres' | 'clickhouse')[] = [];
  let kept = false;
  let normalization: Receipt['normalization'] = null;
  let rehearsed: Receipt['rehearsed'] = null;
  const next: string[] = [];
  try {
    // Without IF NOT EXISTS, so that a database someone else just made stops the run instead of being used.
    stores.postgres(`CREATE DATABASE ${name} TEMPLATE template0`, 'postgres');
    created.push('postgres');
    stores.clickhouse(`CREATE DATABASE ${name} COMMENT 'Copy made by logbird restore'`, 'default');
    created.push('clickhouse');

    stores.copyIn('postgres', join(set, FILES.postgres), dump);
    const restored = stores.inside('postgres', [
      'pg_restore',
      '-U',
      stores.postgresUser,
      '-d',
      name,
      '--no-owner',
      '--exit-on-error',
      '--single-transaction',
      dump,
    ]);
    if (restored.code !== 0) throw new CliError(`pg_restore failed: ${reason(restored, target.env)}`);
    const folder = archive.path.slice(0, archive.path.lastIndexOf('/'));
    stores.inside('clickhouse', ['mkdir', '-p', folder]);
    stores.copyIn('clickhouse', join(set, FILES.clickhouse), archive.path);
    stores.inside('clickhouse', ['chmod', '0644', archive.path]);
    const answer = stores.clickhouse(
      `RESTORE DATABASE ${manifest.databases.clickhouse} AS ${name} FROM ${archive.destination} SETTINGS allow_different_database_def = true`,
      'default',
    );
    if (!/\tRESTORED$/.test(answer)) throw new CliError('ClickHouse did not report RESTORED.');

    checks.push(isolationCheck(stores, name));
    const first = printStores(stores, name);
    checks.push(...comparePrints(print, first, { migrated: false }), rollupCheck('restored totals', first.clickhouse), projectsCheck(stores, name));

    if (options.normalize && !failed()) {
      normalization = hashText(target.root, NORMALIZE);
      normalize(target, stores, name);
      // The script touches ClickHouse only.
      const again = { postgres: first.postgres, clickhouse: printClickHouse(stores, name) };
      const worse = [...comparePrints(first, again, { migrated: false }), rollupCheck('totals', again.clickhouse)].filter(
        (check) => check.status === 'fail',
      );
      checks.push(
        worse.length
          ? fail('normalization', `It changed the copy: ${worse.map((check) => `${check.id}: ${check.detail}`).join(' ')}`)
          : pass('normalization', `${NORMALIZE} ran, and the events and totals stayed the same.`),
      );
    }
    if (options.migrate && !failed()) {
      checks.push(await reachCheck(target, stores, name));
      const states = [postgresMigrations(target.root, first.postgres), clickhouseMigrations(target.root, first.clickhouse)];
      rehearsed = openFiles(target.root, states);
      if (!failed())
        checks.push(
          migrateCopy(
            target,
            run,
            name,
            states.flatMap((state) => state.pending),
          ),
        );
      const edited = changedFiles(rehearsed, openFiles(target.root, states));
      if (edited.length) checks.push(fail('rehearsed files', `Changed while the migrations ran: ${edited.join(', ')}.`, 'Run the restore again.'));
      if (!failed()) {
        const after = printStores(stores, name, first);
        checks.push(
          ...comparePrints(first, after, { migrated: true })
            .filter((check) => check.status !== 'skipped')
            .map((check) => ({ ...check, id: `migrated ${check.id}` })),
          { ...rollupCheck('migrated totals', after.clickhouse) },
          ...[postgresMigrations(target.root, after.postgres), clickhouseMigrations(target.root, after.clickhouse)].map((state) =>
            state.pending.length || state.problems.length
              ? fail(`migrated ${state.store}`, `Still open: ${[...state.pending, ...state.problems].join(', ')}.`)
              : pass(`migrated ${state.store}`, `All ${state.known} migrations are applied.`),
          ),
        );
      }
    }
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    checks.push(fail('restore', error.message));
  } finally {
    stores.inside('postgres', ['rm', '-f', '--', dump]);
    stores.inside('clickhouse', ['rm', '-f', '--', archive.path]);
    if (options.keep) kept = created.length > 0;
    else
      for (const store of created) {
        try {
          if (store === 'postgres') stores.postgres(`DROP DATABASE ${name}`, 'postgres');
          else stores.clickhouse(`DROP DATABASE ${name} SYNC`, 'default');
        } catch {
          next.push(`${name} could not be dropped from ${store}. This run created it, so you can drop it by hand.`);
        }
      }
  }
  const absent = (id: string) => !checks.some((check) => check.id === id);
  if (absent('normalization'))
    checks.push(
      skipped(
        'normalization',
        'The step that must follow a native ClickHouse restore was not rehearsed.',
        options.normalize ? 'An earlier check failed.' : 'Add --normalize.',
      ),
    );
  if (absent('migrations'))
    checks.push(
      skipped(
        'migrations',
        'The set was not migrated to this checkout.',
        options.migrate ? 'An earlier check failed.' : 'Add --migrate before an upgrade.',
      ),
    );
  const ok = !failed();
  const receipt: Receipt = {
    version: 1,
    manifestSha256: manifestHash(set),
    verifiedAt: new Date().toISOString(),
    ok,
    normalization: ok ? normalization : null,
    rehearsed: ok ? rehearsed : null,
    engines,
    checks,
  };
  writeFileSync(join(set, RECEIPT), `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  if (kept) next.push(`The copy is ${name} in both stores. It holds customer data: drop it when you are done.`);
  next.push(
    ok
      ? 'This proves the data of the two stores. Sign-in, stored keys, retention and the queue still need the recovery gate in docs/self-hosting.md.'
      : 'This set is not proven. Keep it and the source as they are, and take a new backup once the failed check is understood.',
  );
  return report('restore', { executed: true, plan, checks, next, data: { set, copy: kept ? name : null, receipt: join(set, RECEIPT) } });
}
