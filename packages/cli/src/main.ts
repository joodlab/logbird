import { readFileSync, realpathSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { runCoverage } from './coverage.ts';
import { CliError, readWorkspace } from './files.ts';
import { runInit } from './init.ts';
import { coverageText, initText } from './report.ts';

export const HELP = `Usage: logbird <command> [options]

In your application:

  logbird init       Plan the Logbird setup of an application. Writes nothing without --write.
    --write          Create the planned files. Existing files are never changed.
    --show           Print the content of every planned file.

  logbird coverage   List the writes in the code and whether each one records an event.
    --write-baseline Save today's result as the baseline.
    --ci             Compare with the baseline. Fails when coverage got worse or a new field is unclassified.
    --strict         With --ci, also fail on new code that could not be followed.

  init and coverage
    --app <folder>   Use one application of a workspace. Repeat it for more.
    --json           Print JSON.

In a checkout of Logbird, to operate an installation. Without --execute these only read and print a plan:

  logbird dev        Run Logbird from source with fictional data, in databases of its own on the servers you already run.
    --name <name>    The databases logbird_dev_<name>. Default: local.
    --port <port>    The console. The API uses the next port. Default: 4600.
    --check          Stop after the checks and a round trip.

  logbird doctor     Check the settings, the services and readiness. --execute also sends one event and reads it back.
    --url <origin>   Where the console answers. Default: the port in the environment file.

  logbird backup     Capture Postgres and ClickHouse with their counts and checksums.
    --out <folder>   Default: .tmp/backups in the checkout.

  logbird restore <set>  Restore a set into new databases, compare it with the capture, and drop them.
    --normalize      Also rehearse the step that follows a native ClickHouse restore.
    --migrate        Also run this checkout's migrations on the copy.
    --into <name>    Name the copy. It must start with logbird_verify_ and not exist.
    --keep           Keep the copy.

  logbird preflight  Say whether an upgrade to this checkout can start.
    --set <set>      The backup to return to. It must have been restored and compared.

  logbird benchmark  List the benchmark profiles. Nothing is measured without --run.
    --run reads      Time a few reads on a small fixture in the databases of logbird dev.

  doctor, backup, restore and preflight
    --env-file <file>, --project <name>, --compose-file <file>   The installation, as you give it to docker compose.
    --postgres-container <name>, --clickhouse-container <name>   The containers, when Compose does not run them.

All commands: --json, --help. logbird --version prints the version.

Exit codes: 0 success, 1 a comparison or check failed, 2 the command could not run.
`;

export interface Output {
  out: (text: string) => void;
  error: (text: string) => void;
}

export function main(args: string[], directory: string, output: Output): number {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args,
        allowPositionals: true,
        options: {
          write: { type: 'boolean', default: false },
          show: { type: 'boolean', default: false },
          'write-baseline': { type: 'boolean', default: false },
          ci: { type: 'boolean', default: false },
          strict: { type: 'boolean', default: false },
          app: { type: 'string', multiple: true, default: [] },
          json: { type: 'boolean', default: false },
          help: { type: 'boolean', short: 'h', default: false },
          version: { type: 'boolean', short: 'v', default: false },
        },
      });
    } catch (error) {
      throw new CliError(`${(error as Error).message}\n\n${HELP}`);
    }
    const { values, positionals } = parsed;
    if (values.version) {
      output.out(`${version}\n`);
      return 0;
    }
    if (values.help || positionals.length === 0) {
      output.out(HELP);
      return values.help ? 0 : 2;
    }
    const [command, ...rest] = positionals;
    if (rest.length || (command !== 'init' && command !== 'coverage')) throw new CliError(`Unknown command: ${positionals.join(' ')}\n\n${HELP}`);
    const foreign = command === 'init' ? (['ci', 'strict', 'write-baseline'] as const) : (['write', 'show'] as const);
    for (const flag of foreign) if (values[flag]) throw new CliError(`--${flag} does not apply to logbird ${command}.`);
    if (values.ci && values['write-baseline']) throw new CliError('Use --ci or --write-baseline, not both.');
    if (values.strict && !values.ci) throw new CliError('--strict needs --ci.');

    const cwd = realpathSync.native(directory);
    const workspace = readWorkspace(cwd);
    if (command === 'init') {
      const report = runInit(workspace, cwd, { only: values.app, write: values.write, version });
      output.out(values.json ? `${JSON.stringify(report, null, 2)}\n` : initText(report, values.show));
      return 0;
    }
    const mode = values.ci ? 'ci' : values['write-baseline'] ? 'write-baseline' : 'report';
    const report = runCoverage(workspace, cwd, { only: values.app, mode, strict: values.strict });
    output.out(values.json ? `${JSON.stringify(report, null, 2)}\n` : coverageText(report));
    return report.ok ? 0 : 1;
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    output.error(`${error.message.trimEnd()}\n`);
    return 2;
  }
}
