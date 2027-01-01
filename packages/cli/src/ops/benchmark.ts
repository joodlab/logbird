import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { CliError } from '../files.ts';
import { clickhouseHttp } from './direct.ts';
import { devEnvironment, devNames, serviceChecks } from './dev.ts';
import { checkoutVersion, reason, type Shell, type Target } from './installation.ts';
import { fail, type OpsReport, pass, report, skipped, warn } from './report.ts';

interface Profile {
  name: string;
  measures: string;
  /** What has to exist before it runs. */
  needs: string;
  command: string;
  load: boolean;
}
/** The benchmark scripts of the repository. Only `reads` is small enough to run from here. */
export const PROFILES: Profile[] = [
  {
    name: 'reads',
    measures: 'Five timings each of search, overview, histogram, facets and entities on 2,000 fictional events, one request at a time',
    needs: 'The databases of logbird dev',
    command: 'logbird benchmark --run reads --execute',
    load: false,
  },
  {
    name: 'ingest-sdk',
    measures: 'Events per second from one SDK process through the API until they are stored, then five overview and search timings',
    needs: 'A running installation for fictional data. It replaces the projects StayDesk and Ledger demo of the workspace Acme',
    command: 'pnpm demo --events 300000 --ledger-events 5000',
    load: true,
  },
  {
    name: 'capacity',
    measures: 'Times and events per second of concurrent writes and reads on two API processes, and whether monthly limits hold exactly',
    needs: 'Running local databases, Mailpit and 5 GiB of free memory. It makes its own scratch databases and removes them',
    command: 'node --env-file=.env --import tsx scripts/capacity.ts',
    load: true,
  },
  {
    name: 'scoped-reads',
    measures: 'p50 and p95 of search, detail, facets and export, with and without a tenant scope',
    needs: 'At least 100,000 events of free capacity. It removes its own project afterwards',
    command: 'node --env-file=.env --import tsx packages/clickhouse/scripts/bench-scoped-read.ts 1000000 30',
    load: true,
  },
  {
    name: 'late-arrivals',
    measures: 'Insert throughput with and without the lateness rollup, and its size',
    needs: 'A scratch ClickHouse database named logbird_t2_scratch_…, because it drops and recreates a view',
    command: 'node --env-file=.env --import tsx packages/clickhouse/scripts/bench-lateness-ingest.ts',
    load: true,
  },
  {
    name: 'webhook-discovery',
    measures: 'The cost of finding events for 1, 10 and 100 webhook endpoints during a historical import',
    needs: 'Scratch Postgres and ClickHouse databases named logbird_t2_scratch_…',
    command: 'node --env-file=.env --import tsx scripts/bench-discovery-window.ts',
    load: true,
  },
  {
    name: 'event-identity',
    measures: 'Inserts, receipts and explorer reads next to 10 million stored events',
    needs: 'A clean checkout, and a fictional project with at least 10 million events',
    command: 'node --env-file=.env --import tsx scripts/benchmark-ingest-identity.ts <project> <commit> immutable',
    load: true,
  },
];
const UNMEASURED = [
  'sustained ingest and retention deletes under load',
  'history of the size you plan to keep',
  'backup, restore and upgrade times at that size',
  'servers and storage on more than one machine',
];
/** What `reads` leaves out besides. */
const UNMEASURED_BY_READS = ['concurrent users and concurrent ingest', ...UNMEASURED];
const FIXTURE = { project: 'seed-staydesk-dev', events: 2000 };

export function listProfiles(): OpsReport {
  return report('benchmark', {
    checks: PROFILES.map(({ name, measures, needs, load, command }) =>
      skipped(name, `${measures}. Needs: ${needs}.${load ? ' This is a load run.' : ''}`, command),
    ),
    data: { profiles: PROFILES.map((profile) => ({ ...profile, status: 'unmeasured' })), unmeasured: UNMEASURED },
    next: [
      'Nothing was measured. A number belongs to the machine, versions and data it was measured with, so record those with it.',
      `No profile measures ${UNMEASURED.join('; ')}.`,
    ],
  });
}

export async function runBenchmark(target: Target, run: Shell, options: { profile: string; name: string; execute: boolean }): Promise<OpsReport> {
  const profile = PROFILES.find((item) => item.name === options.profile);
  if (!profile) throw new CliError(`Unknown profile. Choose one of ${PROFILES.map((item) => item.name).join(', ')}.`);
  if (profile.load)
    throw new CliError(`${profile.name} is a load run, so it is not started from here. On a machine you may load, run:\n  ${profile.command}`);
  // The ports do not matter here: nothing is served.
  const names = devNames(options.name, 4600);
  const env = devEnvironment(target.env, names);
  const plan = [
    `Replace the fictional project ${FIXTURE.project} in ${names.database} with ${FIXTURE.events} generated events (packages/seed).`,
    'Time five sequential calls of each read with packages/clickhouse/scripts/benchmark.ts.',
  ];
  const found = await serviceChecks(target, names);
  const { checks } = found;
  if (checks.every((check) => check.status === 'pass') && (found.postgres !== 'ours' || found.clickhouse !== 'ours'))
    checks.push(fail('fixture databases', `${names.database} does not exist yet.`, 'Run: logbird dev --check --execute'));
  if (!options.execute || checks.some((check) => check.status === 'fail')) return report('benchmark', { plan, checks });

  const seed = run(
    process.execPath,
    [
      '--import',
      'tsx',
      'packages/seed/src/cli.ts',
      '--sink',
      'direct',
      '--project-id',
      FIXTURE.project,
      '--events',
      String(FIXTURE.events),
      '--days',
      '1',
      '--until',
      'now',
      '--reset',
    ],
    { cwd: target.root, env },
  );
  if (seed.code !== 0) return report('benchmark', { executed: true, plan, checks: [...checks, fail('fixture', reason(seed, env))] });
  const stored = Number(await clickhouseHttp(target.env, `SELECT count() FROM ${names.database}.events WHERE project_id = '${FIXTURE.project}'`));
  checks.push(
    stored === FIXTURE.events
      ? pass('fixture', `${stored} events are stored.`)
      : fail('fixture', `${stored} of ${FIXTURE.events} events are stored.`),
  );
  const timed = run(process.execPath, ['--import', 'tsx', join('packages', 'clickhouse', 'scripts', 'benchmark.ts')], { cwd: target.root, env });
  if (timed.code !== 0) return report('benchmark', { executed: true, plan, checks: [...checks, fail('reads', reason(timed, env))] });
  const measured = timed.out
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as { project: string; name?: string; milliseconds?: number[] })
    // The script also times a second project, which is empty here. A time over no rows says nothing.
    .filter((line) => line.project === FIXTURE.project && line.name && line.milliseconds?.length)
    .map(({ name, milliseconds = [] }) => ({ name: name as string, milliseconds }));
  for (const { name, milliseconds } of measured) checks.push(pass(`measured ${name}`, `${milliseconds.join(', ')} ms`));
  if (!measured.length) checks.push(fail('reads', 'The script reported no timing.'));
  const git = (...args: string[]) => run('git', args, { cwd: target.root }).out.trim();
  const changes = git('status', '--porcelain');
  if (changes) checks.push(warn('revision', 'The checkout has uncommitted changes, so nobody else can repeat this run exactly.'));
  const conditions = {
    profile: 'small-fixture',
    events: stored,
    at: new Date().toISOString(),
    logbird: checkoutVersion(target.root),
    revision: git('rev-parse', 'HEAD'),
    clean: !changes,
    node: process.version,
    clickhouse: await clickhouseHttp(target.env, 'SELECT version()'),
    machine: {
      cpu: cpus()[0]?.model.trim() ?? 'unknown',
      threads: cpus().length,
      memoryGB: Math.round(totalmem() / 1e9),
      system: `${process.platform} ${process.arch}`,
    },
  };
  return report('benchmark', {
    executed: true,
    plan,
    checks,
    data: { conditions, measured, unmeasured: UNMEASURED_BY_READS },
    next: [
      `Profile small-fixture: ${stored} events, one request at a time, ClickHouse ${conditions.clickhouse}, ${conditions.machine.cpu}, ${conditions.machine.threads} threads.`,
      'This checks that the reads work and gives a baseline for the same machine. It is not a capacity figure.',
      `Not measured: ${UNMEASURED_BY_READS.join('; ')}.`,
    ],
  });
}
