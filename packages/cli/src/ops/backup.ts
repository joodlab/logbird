import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CliError, readJson } from '../files.ts';
import { comparePrints, type Print, printStores, rollupCheck } from './fingerprint.ts';
import { checkoutVersion, composeArgs, reason, resolveContainers, type Shell, type Target } from './installation.ts';
import { type Check, fail, type OpsReport, pass, report, skipped } from './report.ts';
import { databaseName, type Facts, facts, literal, openStores, size, type Stores } from './stores.ts';

/** The layout in docs/backup-disaster-recovery.md. */
export const FILES = { postgres: 'postgres.dump', clickhouse: 'clickhouse.zip' } as const;
const NOT_INCLUDED = ['the Redis queue', 'ClickHouse users, profiles and row policies', 'the environment file and its secrets', 'proxy certificates'];

export interface Manifest {
  version: 1;
  id: string;
  createdAt: string;
  logbird: { version: string; revision: string | null };
  /** The stores it was taken from, as `facts` identifies them. */
  source: { postgres: string; clickhouse: string };
  databases: { postgres: string; clickhouse: string };
  files: Record<keyof typeof FILES, { name: string; bytes: number; sha256: string }>;
  print: Print;
  notIncluded: string[];
}

function hashFile(file: string): string {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const handle = openSync(file, 'r');
  try {
    for (let read = readSync(handle, buffer); read > 0; read = readSync(handle, buffer)) hash.update(buffer.subarray(0, read));
  } finally {
    closeSync(handle);
  }
  return hash.digest('hex');
}

/** Reads a backup set and proves its files are the ones that were captured. */
export function readSet(dir: string): { manifest: Manifest; checks: Check[] } {
  const file = join(dir, 'manifest.json');
  if (!existsSync(file)) throw new CliError(`${dir} is not a backup set: it has no manifest.json.`);
  const manifest = readJson(file, 'manifest.json') as Manifest;
  if (manifest?.version !== 1 || !manifest.print?.postgres || !manifest.print.clickhouse || !manifest.files)
    throw new CliError('manifest.json is not a backup manifest this version can read.');
  // The name reaches the RESTORE statement, and a set can come from anywhere.
  databaseName(manifest.databases.clickhouse);
  const checks = (Object.keys(FILES) as (keyof typeof FILES)[]).map((kind) => {
    const expected = manifest.files[kind];
    const path = join(dir, FILES[kind]);
    if (!existsSync(path)) return fail(`file ${FILES[kind]}`, 'It is missing from the set.');
    return statSync(path).size === expected.bytes && hashFile(path) === expected.sha256
      ? pass(`file ${FILES[kind]}`, `${size(expected.bytes)}, and its SHA-256 matches the manifest.`)
      : fail(
          `file ${FILES[kind]}`,
          'Its size or SHA-256 differs from the manifest.',
          'Copy the set again from its off-host location, or use another set.',
        );
  });
  return { manifest, checks };
}

/** Where ClickHouse writes an archive, without a change to its configuration. */
export function archiveLocation({ disk, backups }: Facts['clickhouse'], name: string): { destination: string; path: string } {
  return backups
    ? { destination: `Disk('backups', ${literal(name)})`, path: `${backups}${name}` }
    : { destination: `File(${literal(name)})`, path: `${disk}backups/${name}` };
}

/** What makes a capture unsafe or incomplete before it starts. */
export function sourceChecks({ pending, leftovers }: Facts['clickhouse']): Check[] {
  return [
    pending
      ? fail(
          'clickhouse mutations',
          `${pending} are not finished.`,
          'Wait for them. See "Stuck retention deletes" in docs/self-hosting.md if they do not finish.',
        )
      : pass('clickhouse mutations', 'None is pending.'),
    leftovers.length
      ? fail(
          'interrupted work',
          `ClickHouse still has ${leftovers.join(', ')}.`,
          'A migration or restore stopped half way. Finish it first: such a table can hold the only complete copy.',
        )
      : pass('interrupted work', 'No table of an unfinished migration or restore.'),
  ];
}

/** `named` and `running` say what it means for the caller that writers are unknown or active. */
export function writersCheck(target: Target, stores: Stores, run: Shell, { named, running }: { named: string; running: string }): Check {
  if (stores.containers.named) return skipped('writers', `The containers were named, so which servers and workers use them is unknown. ${named}`);
  const result = run('docker', [...composeArgs(target), 'ps', '--services', '--status', 'running'], { cwd: target.root });
  if (result.code !== 0) return fail('writers', `docker compose could not list its services: ${reason(result, target.env)}`);
  const active = result.out.split(/\s+/).filter((service) => ['app', 'server', 'worker'].includes(service));
  return active.length
    ? fail(
        'writers',
        `${active.join(', ')} ${active.length === 1 ? 'is' : 'are'} running, and ${running}`,
        'Block ingress, then stop them with your installation’s Compose flags: docker compose stop app server worker',
      )
    : pass('writers', 'app, server and worker are stopped.');
}

const revision = (root: string, run: Shell): string | null => {
  const result = run('git', ['rev-parse', 'HEAD'], { cwd: root });
  return result.code === 0 ? result.out.trim() : null;
};

export function runBackup(target: Target, run: Shell, options: { out: string; execute: boolean; now?: Date }): OpsReport {
  const stores = openStores(target, resolveContainers(target, run), run);
  const id = `logbird-${(options.now ?? new Date()).toISOString().replace(/[-:]|\.\d+/g, '')}-${randomBytes(2).toString('hex')}`;
  const directory = join(options.out, id);
  const { postgres, clickhouse } = facts(stores);
  let existing = resolve(options.out);
  while (!existsSync(existing)) existing = dirname(existing);
  const host = statfsSync(existing);
  const room = (name: string, free: number, needed: number) =>
    free > needed * 1.2
      ? pass(`disk ${name}`, `${size(free)} free for at most ${size(needed)}.`)
      : fail(`disk ${name}`, `${size(free)} free, and the copy can need ${size(needed)}.`, 'Free some space or choose another --out folder.');
  const checks = [
    writersCheck(target, stores, run, {
      named: 'The content is compared before and after the capture.',
      running: 'the two stores must be captured at the same moment.',
    }),
    ...sourceChecks(clickhouse),
    room('postgres', postgres.free, postgres.used),
    room('clickhouse', clickhouse.free, clickhouse.used),
    room('host', Number(host.bavail) * host.bsize, postgres.used + clickhouse.used),
  ];
  const plan = [
    `Read counts and checksums of Postgres ${stores.names.postgres} and ClickHouse ${stores.names.clickhouse}.`,
    'Dump Postgres with pg_dump and ClickHouse with BACKUP DATABASE, inside their containers.',
    `Copy both to ${directory}, and remove the copies in the containers.`,
    'Read the counts and checksums again. If they changed, a writer was active and the set is discarded.',
  ];
  if (!options.execute || checks.some((check) => check.status === 'fail')) return report('backup', { plan, checks });

  const before = printStores(stores);
  checks.push(rollupCheck('source totals', before.clickhouse));
  if (checks.at(-1)?.status === 'fail') return report('backup', { plan, checks });
  const partial = `${directory}.partial`;
  mkdirSync(partial, { recursive: true, mode: 0o700 });
  const dump = `/tmp/${id}.pg.dump`;
  const archive = archiveLocation(clickhouse, `${id}.zip`);
  let complete = false;
  try {
    const dumped = stores.inside('postgres', [
      'pg_dump',
      '-U',
      stores.postgresUser,
      '-d',
      stores.names.postgres,
      '--format=custom',
      `--file=${dump}`,
    ]);
    if (dumped.code !== 0) throw new CliError(`pg_dump failed: ${reason(dumped, target.env)}`);
    const contents = stores.inside('postgres', ['pg_restore', '--list', dump]);
    const captured = new Set([...contents.out.matchAll(/ TABLE DATA public (\S+) /g)].map((match) => match[1]));
    const absent = Object.keys(before.postgres.tables).filter((name) => !captured.has(name));
    checks.push(
      contents.code !== 0 || absent.length
        ? fail(
            'postgres archive',
            contents.code ? `pg_restore cannot read it: ${reason(contents, target.env)}` : `It has no data entry for ${absent.join(', ')}.`,
          )
        : pass('postgres archive', `pg_restore lists the data of all ${captured.size} tables.`),
    );
    const answer = stores.clickhouse(`BACKUP DATABASE ${stores.names.clickhouse} TO ${archive.destination}`, 'default');
    checks.push(
      /\tBACKUP_CREATED$/.test(answer)
        ? pass('clickhouse archive', 'ClickHouse reports BACKUP_CREATED.')
        : fail('clickhouse archive', 'ClickHouse did not report BACKUP_CREATED.'),
    );
    stores.copyOut('postgres', dump, join(partial, FILES.postgres));
    stores.copyOut('clickhouse', archive.path, join(partial, FILES.clickhouse));
    const moved = comparePrints(before, printStores(stores), { migrated: false }).filter((check) => check.status === 'fail');
    checks.push(
      moved.length
        ? fail(
            'unchanged source',
            `The source changed during the capture: ${moved.map((check) => check.id).join(', ')}.`,
            'Stop every server and worker that uses these databases, then run the backup again.',
          )
        : pass('unchanged source', 'Both stores had the same content before and after the capture.'),
    );
    if (checks.every((check) => check.status !== 'fail')) {
      const manifest: Manifest = {
        version: 1,
        id,
        createdAt: new Date().toISOString(),
        logbird: { version: checkoutVersion(target.root), revision: revision(target.root, run) },
        source: { postgres: postgres.id, clickhouse: clickhouse.id },
        databases: stores.names,
        files: Object.fromEntries(
          Object.entries(FILES).map(([kind, name]) => [
            kind,
            { name, bytes: statSync(join(partial, name)).size, sha256: hashFile(join(partial, name)) },
          ]),
        ) as Manifest['files'],
        print: before,
        notIncluded: NOT_INCLUDED,
      };
      writeFileSync(join(partial, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
      renameSync(partial, directory);
      complete = true;
    }
  } finally {
    stores.inside('postgres', ['rm', '-f', '--', dump]);
    stores.inside('clickhouse', ['rm', '-f', '--', archive.path]);
    // This run made the folder, and a half set must not be mistaken for a backup.
    if (!complete) rmSync(partial, { recursive: true, force: true });
  }
  return report('backup', {
    executed: true,
    plan,
    checks,
    data: complete ? { set: directory } : null,
    next: complete
      ? [
          `The set is ${directory}. It holds customer data and is not encrypted.`,
          `It is not proven yet. Restore it into new databases and compare: logbird restore ${directory} --execute`,
          `It does not include ${NOT_INCLUDED.join(', ')}. Keep those too, as docs/backup-disaster-recovery.md lists them.`,
          'Copy the set off this host, and check the SHA-256 values there.',
          'Start the services you stopped, and check /readyz before you open ingress.',
        ]
      : ['No set was kept. Fix the failed check and run the backup again. The source was only read.'],
  });
}

export const manifestHash = (dir: string): string =>
  createHash('sha256')
    .update(readFileSync(join(dir, 'manifest.json')))
    .digest('hex');
