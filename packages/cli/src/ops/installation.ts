import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { SECRET_FIELD } from '../coverage.ts';
import { CliError, readJson } from '../files.ts';

export type Environment = Record<string, string>;
export interface Result {
  code: number;
  out: string;
  error: string;
}
export type Shell = (command: string, args: string[], options?: { input?: string; env?: Environment; cwd?: string }) => Result;

export const shell: Shell = (command, args, { input, env, cwd } = {}) => {
  const result = spawnSync(command, args, {
    input,
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) return { code: 127, out: '', error: `${command} could not be started (${(result.error as NodeJS.ErrnoException).code}).` };
  return { code: result.status ?? 1, out: result.stdout, error: result.stderr };
};

/** The Logbird checkout around a folder. These commands run its scripts and read its migrations and Compose files. */
export function findCheckout(cwd: string): string {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const file = join(dir, 'package.json');
    if (existsSync(file) && (readJson(file, 'package.json') as { name?: string }).name === '@logbird/root') return dir;
    if (dirname(dir) === dir)
      throw new CliError('Run this command in a checkout of the Logbird repository. It uses the scripts and migrations there.');
  }
}
export const checkoutVersion = (root: string): string => (readJson(join(root, 'package.json'), 'package.json') as { version: string }).version;

export interface Target {
  root: string;
  envFile: string;
  env: Environment;
  project?: string;
  composeFiles: string[];
  postgresContainer?: string;
  clickhouseContainer?: string;
}
export interface Containers {
  postgres: string;
  clickhouse: string;
  /** Named on the command line. Otherwise they are the services of the Compose project. */
  named: boolean;
}

export function readEnvironment(file: string): Environment {
  if (!existsSync(file)) throw new CliError(`${file} does not exist. Name the installation's environment file with --env-file.`);
  return parseEnv(readFileSync(file, 'utf8')) as Environment;
}

export function readTarget(cwd: string, options: Partial<Record<string, string | string[] | boolean>>): Target {
  const root = findCheckout(cwd);
  const text = (name: string) => options[name] as string | undefined;
  const envFile = text('env-file') ? resolve(cwd, text('env-file') as string) : join(root, '.env');
  const postgres = text('postgres-container');
  const clickhouse = text('clickhouse-container');
  if (Boolean(postgres) !== Boolean(clickhouse)) throw new CliError('Give --postgres-container and --clickhouse-container together.');
  return {
    root,
    envFile,
    env: readEnvironment(envFile),
    composeFiles: ((options['compose-file'] as string[] | undefined) ?? []).map((file) => resolve(cwd, file)),
    ...(text('project') ? { project: text('project') as string } : {}),
    ...(postgres && clickhouse ? { postgresContainer: postgres, clickhouseContainer: clickhouse } : {}),
  };
}

export const composeArgs = (target: Target): string[] => [
  'compose',
  '--env-file',
  target.envFile,
  ...(target.project ? ['-p', target.project] : []),
  ...target.composeFiles.flatMap((file) => ['-f', file]),
];

/** Removes connection credentials and every secret of the environment file from a tool's output. */
export function redact(text: string, env: Environment): string {
  let clean = text.replace(/:\/\/[^\s/@]*@/g, '://[redacted]@');
  for (const [name, value] of Object.entries(env)) if (SECRET_FIELD.test(name) && value.length >= 6) clean = clean.replaceAll(value, '[redacted]');
  return clean;
}
/** The end of a tool's error, where the reason usually is. ClickHouse repeats the whole query after it, and Node.js adds the stack. */
export const reason = (result: Result, env: Environment): string =>
  redact((result.error.trim() || result.out.trim() || `exit code ${result.code}`).split(/\n\(query: |\n\s+at /)[0] as string, env)
    .replace(/\s*\n\s*/g, '\n')
    .slice(-600)
    .trim();

export function resolveContainers(target: Target, run: Shell): Containers {
  if (target.postgresContainer && target.clickhouseContainer) {
    for (const name of [target.postgresContainer, target.clickhouseContainer]) {
      const found = run('docker', ['inspect', '--format', '{{.State.Running}}', name]);
      if (found.code !== 0 || found.out.trim() !== 'true') throw new CliError(`The container ${name} is not running.`);
    }
    return { postgres: target.postgresContainer, clickhouse: target.clickhouseContainer, named: true };
  }
  const id = (service: string) => {
    const result = run('docker', [...composeArgs(target), 'ps', '--quiet', service], { cwd: target.root });
    if (result.code !== 0) throw new CliError(`docker compose could not list its services: ${reason(result, target.env)}`);
    const ids = result.out.trim().split(/\s+/).filter(Boolean);
    if (ids.length !== 1)
      throw new CliError(
        `Compose runs ${ids.length} ${service} containers for this installation, and this needs one. Give the installation's --project, --env-file and --compose-file, or name the containers with --postgres-container and --clickhouse-container. A database outside Docker needs its provider's backup procedure.`,
      );
    return ids[0] as string;
  };
  return { postgres: id('postgres'), clickhouse: id('clickhouse'), named: false };
}
