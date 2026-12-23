import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from '../files.ts';
import { manifestHash, readSet, sourceChecks } from './backup.ts';
import { major, printClickHouse, printPostgres, rollupCheck } from './fingerprint.ts';
import { checkoutVersion, resolveContainers, type Shell, type Target } from './installation.ts';
import { clickhouseMigrations, type MigrationState, postgresMigrations } from './migrations.ts';
import { type Check, fail, type OpsReport, pass, report, warn } from './report.ts';
import { RECEIPT, type Receipt } from './restore.ts';
import { facts, openStores, size } from './stores.ts';

const DAY = 24 * 60 * 60 * 1000;
/** ClickHouse migrations that copy the event index, so they need room for a second one. */
const COPIES = ['006_event_ids.sql', '007_event_ids_merge_tree.sql', '008_event_ids_granularity.sql'];

function migrationCheck({ store, known, applied, pending, problems }: MigrationState): Check {
  if (problems.length)
    return fail(
      `${store} migrations`,
      `${problems.join('. ')}.`,
      'Use the checkout of the release that made this database, or a newer one. Never edit the migration table to pass.',
    );
  if (applied === 0) return fail(`${store} migrations`, 'None is applied, so this is not a Logbird database.');
  return pass(
    `${store} migrations`,
    pending.length ? `${applied} applied. The upgrade runs ${pending.length}: ${pending.join(', ')}.` : `All ${known} are applied.`,
  );
}

/** A backup counts only when a restore of exactly these files was compared and its receipt says so. */
export function backupChecks(set: string, target: { pending: string[]; appliedNow: string[] }, now: Date): Check[] {
  const { manifest, checks } = readSet(set);
  const again = `Run: logbird restore ${set} --normalize --migrate --execute`;
  const file = join(set, RECEIPT);
  const receipt = existsSync(file) ? (readJson(file, RECEIPT) as Receipt) : undefined;
  if (!receipt || receipt.manifestSha256 !== manifestHash(set))
    checks.push(fail('restore proof', 'This set was never restored and compared.', again));
  else if (!receipt.ok) checks.push(fail('restore proof', `The restore on ${receipt.verifiedAt} failed.`, 'Take a new backup and verify it.'));
  else {
    checks.push(pass('restore proof', `Restored and compared on ${receipt.verifiedAt}.`));
    const untried = target.pending.filter((name) => !receipt.migrated?.includes(name));
    checks.push(
      untried.length
        ? fail('rehearsal', `Not tried on a copy: ${untried.join(', ')}.`, again)
        : pass('rehearsal', target.pending.length ? 'Every open migration ran on the restored copy.' : 'No migration is open.'),
    );
    if (!receipt.normalized) checks.push(warn('normalization', 'The step that must follow a native ClickHouse restore was not rehearsed.', again));
  }
  const captured = new Set([
    ...manifest.print.postgres.migrations.filter((item) => item.state === 'applied').map((item) => item.name),
    ...manifest.print.clickhouse.migrations,
  ]);
  const missing = target.appliedNow.filter((name) => !captured.has(name));
  checks.push(
    missing.length
      ? fail('backup schema', `The set is from before ${missing.join(', ')}.`, 'Take a backup of the current installation.')
      : pass('backup schema', 'The set has the migrations that the installation has now.'),
  );
  const age = now.getTime() - Date.parse(manifest.createdAt);
  checks.push(
    age <= DAY
      ? pass('backup age', `Taken ${(age / 3_600_000).toFixed(1)} hours ago.`)
      : warn(
          'backup age',
          `Taken ${(age / DAY).toFixed(1)} days ago. Everything since then would be lost.`,
          'Take the final backup after the writers have stopped.',
        ),
  );
  return checks;
}

export function runPreflight(target: Target, run: Shell, options: { set?: string; now?: Date }): OpsReport {
  const stores = openStores(target, resolveContainers(target, run), run);
  const version = checkoutVersion(target.root);
  const { clickhouse: server } = facts(stores);
  const postgres = printPostgres(stores);
  const clickhouse = printClickHouse(stores);
  const states = [postgresMigrations(target.root, postgres), clickhouseMigrations(target.root, clickhouse)] as const;
  const [chMajor = 0, chMinor = 0] = clickhouse.version.split('.').map(Number);
  const checks = [
    chMajor > 26 || (chMajor === 26 && chMinor >= 9)
      ? pass('clickhouse version', `${clickhouse.version}. Logbird needs 26.9 or newer.`)
      : fail('clickhouse version', `${clickhouse.version}. The server and worker refuse to start below 26.9.`),
    major(postgres.version) >= 17
      ? pass('postgres version', `${postgres.version}. The Compose file uses 17.`)
      : warn('postgres version', `${postgres.version}. The Compose file uses 17, and older versions are not tested.`),
    ...states.map(migrationCheck),
    ...sourceChecks(server),
    rollupCheck('event totals', clickhouse),
  ];
  const pinned = target.env.LOGBIRD_VERSION;
  if (!stores.containers.named && pinned)
    checks.push(
      pinned === version
        ? pass('image version', `LOGBIRD_VERSION is ${pinned}, like this checkout.`)
        : warn(
            'image version',
            `LOGBIRD_VERSION is ${pinned}, and this checkout is ${version}.`,
            'Compose starts the version in the environment file. Set it to the release you tested.',
          ),
    );
  const copies = states[1].pending.filter((name) => COPIES.includes(name));
  const { free, used } = server;
  checks.push(
    !copies.length
      ? pass('disk', `${size(free)} free. No open migration copies the event index.`)
      : free > used * 2
        ? pass('disk', `${size(free)} free for ${copies.join(', ')}, which copy the event index. The database uses ${size(used)}.`)
        : fail('disk', `${size(free)} free, and ${copies.join(', ')} copy the event index of a ${size(used)} database.`),
  );
  if (options.set) {
    const appliedNow = [...postgres.migrations.filter((item) => item.state === 'applied').map((item) => item.name), ...clickhouse.migrations];
    checks.push(...backupChecks(options.set, { pending: states.flatMap((state) => state.pending), appliedNow }, options.now ?? new Date()));
  } else
    checks.push(
      fail(
        'backup',
        'No backup was named, so there is no proven way back.',
        'Run logbird backup, then logbird restore, then name the set with --set.',
      ),
    );
  const ok = checks.every((check) => check.status !== 'fail');
  return report('preflight', {
    checks,
    data: { version, migrations: states },
    next: ok
      ? [
          'This read the installation and changed nothing. Follow "Upgrades and backups" in docs/self-hosting.md for the upgrade itself.',
          'Read the sections there for the releases you pass, such as worker and server order. This command does not check them.',
        ]
      : ['Do not start the upgrade. Fix the failed checks and run logbird preflight again.'],
  });
}
