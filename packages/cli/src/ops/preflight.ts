import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from '../files.ts';
import { type Manifest, manifestHash, readSet, sourceChecks, writersCheck } from './backup.ts';
import { comparePrints, major, type Print, printStores, rollupCheck } from './fingerprint.ts';
import { checkoutVersion, resolveContainers, type Shell, type Target } from './installation.ts';
import { changedFiles, clickhouseMigrations, hashText, type MigrationState, openFiles, postgresMigrations } from './migrations.ts';
import { type Check, fail, type OpsReport, pass, report, skipped, warn } from './report.ts';
import { NORMALIZE, RECEIPT, type Receipt } from './restore.ts';
import { facts, openStores, size } from './stores.ts';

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

/** The checks a restore must have passed. Without --migrate it has only the first. */
const COMPARED = ['isolation', 'postgres rows', 'clickhouse rows', 'clickhouse schema', 'restored totals'];
const REHEARSED = ['migrations', 'migrated clickhouse rows', 'migrated totals', 'migrated postgres', 'migrated clickhouse'];

/** Reads the result of a restore. What it says counts only as far as its own checks support it. */
function readReceipt(set: string): { receipt: Receipt; normalized: boolean; rehearsed: boolean } | string {
  const file = join(set, RECEIPT);
  if (!existsSync(file)) return 'This set was never restored and compared.';
  const receipt = readJson(file, RECEIPT) as Partial<Receipt> | null;
  if (receipt?.manifestSha256 !== manifestHash(set)) return 'The recorded restore was of another set.';
  if (receipt.ok !== true) return `The restore on ${receipt.verifiedAt} failed.`;
  const checks = Array.isArray(receipt.checks) ? receipt.checks : [];
  const passed = (ids: string[]) => ids.every((id) => checks.some((check) => check.id === id && check.status === 'pass'));
  const said = (id: string, ...status: Check['status'][]) => checks.some((check) => check.id === id && status.includes(check.status));
  if (
    !passed(COMPARED) ||
    !said('postgres schema', 'pass', 'skipped') ||
    checks.some((check) => check.status === 'fail') ||
    !receipt.engines?.postgres ||
    !receipt.engines.clickhouse
  )
    return 'The recorded restore does not say that everything was compared.';
  // Migrations may change values in Postgres, which the restore reports as a warning.
  const rehearsed = passed(REHEARSED) && said('migrated postgres rows', 'pass', 'warn');
  return { receipt: receipt as Receipt, normalized: passed(['normalization']), rehearsed };
}

interface Live {
  root: string;
  /** `Facts` ids of the two stores. */
  source: Manifest['source'];
  print: Print;
  states: readonly MigrationState[];
}
const minor = (version: string): string => version.split('.').slice(0, 2).join('.');

/** Whether this set, as it was restored and compared, holds what the installation holds now and saw the migrations it will run. */
function backupChecks(set: string, { root, source, print, states }: Live): Check[] {
  const { manifest, checks } = readSet(set);
  const again = `Run: logbird restore ${set} --normalize --migrate --execute`;
  const renew = 'Stop the writers, take a new backup, restore it with --normalize --migrate, and run preflight again.';

  const others = (['postgres', 'clickhouse'] as const).filter((store) => manifest.source?.[store] !== source[store]);
  const names = { postgres: 'another Postgres database', clickhouse: 'another ClickHouse database' };
  if (others.length)
    checks.push(
      fail(
        'backup source',
        manifest.source ? `The set is from ${others.map((store) => names[store]).join(' and ')}.` : 'The set does not say where it is from.',
        renew,
      ),
      skipped('current data', 'Not compared, because the set is not from this installation.'),
    );
  else {
    const drift = comparePrints(manifest.print, print, { migrated: false }).filter((check) => check.status === 'fail');
    checks.push(
      pass('backup source', 'The set is from these two databases.'),
      drift.length
        ? fail(
            'current data',
            `The installation changed since ${manifest.createdAt}. ${drift.map((check) => `${check.id}: ${check.detail}`).join(' ')}`,
            renew,
          )
        : pass('current data', `Both databases hold what was captured on ${manifest.createdAt}.`),
    );
  }

  const proof = readReceipt(set);
  if (typeof proof === 'string') return [...checks, fail('restore proof', proof, again)];
  const { receipt, normalized, rehearsed } = proof;
  checks.push(pass('restore proof', `Restored and compared on ${receipt.verifiedAt}.`));
  // The servers of the rehearsal can be others. Only their versions matter here.
  const { postgres, clickhouse } = receipt.engines;
  if (major(postgres) !== major(print.postgres.version) || minor(clickhouse) !== minor(print.clickhouse.version))
    checks.push(
      warn(
        'restore servers',
        `The copy was on Postgres ${postgres} and ClickHouse ${clickhouse}, and this is ${print.postgres.version} and ${print.clickhouse.version}. That a restore and the migrations work on these versions is not proven.`,
        'Restore the set on servers with the same versions.',
      ),
    );
  checks.push(
    receipt.normalization === hashText(root, NORMALIZE) && normalized
      ? pass('normalization', `${NORMALIZE} ran on the copy.`)
      : fail('normalization', `${NORMALIZE}, as it is in this checkout, did not run on the copy. Every native ClickHouse restore needs it.`, again),
  );
  const open = openFiles(root, states);
  if (!Object.keys(open).length) return [...checks, pass('rehearsal', 'No migration is open.')];
  const untried = changedFiles(open, receipt.rehearsed ?? {});
  checks.push(
    untried.length || !rehearsed
      ? fail(
          'rehearsal',
          untried.length
            ? `Not what ran on the copy: ${untried.join(', ')}.`
            : 'The recorded restore does not say that the migrations were compared.',
          again,
        )
      : pass('rehearsal', 'Exactly the open migrations of this checkout ran on the copy.'),
  );
  return checks;
}

export function runPreflight(target: Target, run: Shell, options: { set?: string }): OpsReport {
  const stores = openStores(target, resolveContainers(target, run), run);
  const version = checkoutVersion(target.root);
  const servers = facts(stores);
  const { clickhouse: server } = servers;
  const print = printStores(stores);
  const { postgres, clickhouse } = print;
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
    writersCheck(target, stores, run, {
      named: 'The backup was compared with this moment only.',
      running: 'what they write from now on is not in the backup.',
    }),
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
  if (options.set)
    checks.push(...backupChecks(options.set, { root: target.root, source: { postgres: servers.postgres.id, clickhouse: server.id }, print, states }));
  else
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
          'The set holds what both databases held a moment ago. Keep every writer stopped until the upgrade is done: one write makes this result stale.',
          'The migrations of this checkout were tried. The images that Compose starts were not checked, so use the ones of this version.',
          'This read the installation and changed nothing. Follow "Upgrades and backups" in docs/self-hosting.md for the upgrade itself.',
          'Read the sections there for the releases you pass, such as worker and server order. This command does not check them.',
        ]
      : ['Do not start the upgrade. Fix the failed checks and run logbird preflight again.'],
  });
}
