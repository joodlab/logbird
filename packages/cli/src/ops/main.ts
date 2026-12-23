import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CliError } from '../files.ts';
import type { Output } from '../main.ts';
import { runBackup } from './backup.ts';
import { listProfiles, runBenchmark } from './benchmark.ts';
import { runDev } from './dev.ts';
import { runDoctor } from './doctor.ts';
import { findCheckout, readTarget, shell } from './installation.ts';
import { runPreflight } from './preflight.ts';
import { type OpsReport, reportText } from './report.ts';
import { runRestore } from './restore.ts';

const TARGET = ['env-file', 'project', 'compose-file', 'postgres-container', 'clickhouse-container'];
/** The options each command takes, next to --execute, --json and --help. */
const COMMANDS: Record<string, string[]> = {
  dev: ['env-file', 'name', 'port', 'check'],
  doctor: [...TARGET, 'url'],
  backup: [...TARGET, 'out'],
  restore: [...TARGET, 'into', 'normalize', 'migrate', 'keep'],
  preflight: [...TARGET, 'set'],
  benchmark: ['env-file', 'name', 'run'],
};
export const isOperation = (command: string | undefined): boolean => command !== undefined && Object.hasOwn(COMMANDS, command);

export async function operate(args: string[], directory: string, output: Output, help: string): Promise<number> {
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args,
        allowPositionals: true,
        options: {
          'env-file': { type: 'string' },
          project: { type: 'string', short: 'p' },
          'compose-file': { type: 'string', short: 'f', multiple: true },
          'postgres-container': { type: 'string' },
          'clickhouse-container': { type: 'string' },
          name: { type: 'string', default: 'local' },
          port: { type: 'string', default: '4600' },
          check: { type: 'boolean', default: false },
          url: { type: 'string' },
          out: { type: 'string' },
          into: { type: 'string' },
          normalize: { type: 'boolean', default: false },
          migrate: { type: 'boolean', default: false },
          keep: { type: 'boolean', default: false },
          set: { type: 'string' },
          run: { type: 'string' },
          execute: { type: 'boolean', default: false },
          json: { type: 'boolean', default: false },
          help: { type: 'boolean', short: 'h', default: false },
        },
        tokens: true,
      });
    } catch (error) {
      throw new CliError(`${(error as Error).message}\n\n${help}`);
    }
    const { values, positionals, tokens } = parsed;
    if (values.help) {
      output.out(help);
      return 0;
    }
    const [command = '', ...rest] = positionals;
    const allowed = [...(COMMANDS[command] ?? []), 'execute', 'json'];
    for (const token of tokens)
      if (token.kind === 'option' && !allowed.includes(token.name)) throw new CliError(`--${token.name} does not apply to logbird ${command}.`);
    if (rest.length !== (command === 'restore' ? 1 : 0))
      throw new CliError(command === 'restore' ? 'Name one backup set: logbird restore <folder>' : `logbird ${command} takes no other argument.`);

    const finish = (result: OpsReport): number => {
      output.out(values.json ? `${JSON.stringify(result, null, 2)}\n` : reportText(result));
      return result.ok ? 0 : 1;
    };
    if (command === 'benchmark' && !values.run) {
      if (values.execute) throw new CliError('--execute needs --run <profile>.');
      return finish(listProfiles());
    }
    const target = readTarget(directory, values);
    const { execute } = values;
    switch (command) {
      case 'dev':
        // Progress goes to stderr, so that --json prints one document.
        return finish(await runDev(target, shell, { name: values.name, port: Number(values.port), check: values.check, execute, say: output.error }));
      case 'doctor':
        return finish(await runDoctor(target, shell, { execute, ...(values.url ? { url: values.url } : {}) }));
      case 'backup':
        return finish(
          runBackup(target, shell, { out: resolve(directory, values.out ?? resolve(findCheckout(directory), '.tmp', 'backups')), execute }),
        );
      case 'restore': {
        const { normalize, migrate, keep, into } = values;
        return finish(
          await runRestore(target, shell, resolve(directory, rest[0] as string), { normalize, migrate, keep, execute, ...(into ? { into } : {}) }),
        );
      }
      case 'preflight':
        if (execute) throw new CliError('logbird preflight only reads, so it has no --execute.');
        return finish(runPreflight(target, shell, values.set ? { set: resolve(directory, values.set) } : {}));
      default:
        return finish(await runBenchmark(target, shell, { profile: values.run as string, name: values.name, execute }));
    }
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    output.error(`${error.message.trimEnd()}\n`);
    return 2;
  }
}
