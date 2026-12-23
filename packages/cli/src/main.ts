import { readFileSync, realpathSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { runCoverage } from './coverage.ts';
import { CliError, readWorkspace } from './files.ts';
import { runInit } from './init.ts';
import { coverageText, initText } from './report.ts';

const HELP = `Usage: logbird <command> [options]

  logbird init       Plan the Logbird setup of an application. Writes nothing without --write.
    --write          Create the planned files. Existing files are never changed.
    --show           Print the content of every planned file.

  logbird coverage   List the writes in the code and whether each one records an event.
    --write-baseline Save today's result as the baseline.
    --ci             Compare with the baseline. Fails when coverage got worse or a new field is unclassified.
    --strict         With --ci, also fail on new code that could not be followed.

  Both commands
    --app <folder>   Use one application of a workspace. Repeat it for more.
    --json           Print JSON.
    --help, --version

Exit codes: 0 success, 1 the comparison failed, 2 the command could not run.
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
