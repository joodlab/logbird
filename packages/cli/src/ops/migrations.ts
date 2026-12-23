import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CliError } from '../files.ts';
import type { ClickHousePrint, PostgresPrint } from './fingerprint.ts';

export interface MigrationState {
  store: 'postgres' | 'clickhouse';
  /** Migrations in this checkout. */
  known: number;
  applied: number;
  /** In the checkout and not in the database: an upgrade runs these. */
  pending: string[];
  /** What makes an upgrade unsafe. */
  problems: string[];
}

const FOLDERS = { postgres: 'packages/database/prisma/migrations', clickhouse: 'packages/clickhouse/migrations' } as const;
/** What runs the open migrations of a store. For ClickHouse, some of them are steps in this code. */
const RUNNERS = {
  postgres: ['packages/database/prisma.config.ts', 'node_modules/prisma/package.json'],
  clickhouse: [
    'packages/clickhouse/scripts/migrate.ts',
    'packages/clickhouse/src/client.ts',
    'packages/clickhouse/src/migrations.ts',
    'packages/clickhouse/src/event-id-migration.ts',
    'packages/clickhouse/src/index-repair.ts',
  ],
} as const;

/** SHA-256 of a file of the checkout. Git can check it out with other line endings, so those do not count. */
export function hashText(root: string, file: string): string {
  const path = join(root, file);
  if (!existsSync(path)) throw new CliError(`${file} is missing. Run pnpm install in a complete checkout.`);
  return createHash('sha256').update(readFileSync(path, 'utf8').replaceAll('\r\n', '\n')).digest('hex');
}
/** Every file that decides what the open migrations do, with its checksum. Empty when none is open. */
export const openFiles = (root: string, states: readonly MigrationState[]): Record<string, string> =>
  Object.fromEntries(
    states
      .filter(({ pending }) => pending.length)
      .flatMap(({ store, pending }) => [
        ...pending.map((name) => `${FOLDERS[store]}/${store === 'postgres' ? `${name}/migration.sql` : name}`),
        ...RUNNERS[store],
      ])
      .map((file) => [file, hashText(root, file)]),
  );
/** The files that only one side has, or that differ. */
export const changedFiles = (one: Record<string, string>, other: Record<string, string>): string[] =>
  [...new Set([...Object.keys(one), ...Object.keys(other)])].filter((file) => one[file] !== other[file]);

export function postgresMigrations(root: string, { migrations }: Pick<PostgresPrint, 'migrations'>): MigrationState {
  const folder = join(root, FOLDERS.postgres);
  const known = readdirSync(folder).filter((name) => existsSync(join(folder, name, 'migration.sql')));
  const applied = new Map(migrations.filter((item) => item.state === 'applied').map((item) => [item.name, item.checksum]));
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  return {
    store: 'postgres',
    known: known.length,
    applied: applied.size,
    pending: known.filter((name) => !applied.has(name)).sort(),
    problems: [
      ...migrations.filter((item) => item.state === 'failed' && !applied.has(item.name)).map((item) => `${item.name} failed and was not resolved`),
      ...[...applied.keys()].filter((name) => !known.includes(name)).map((name) => `${name} is applied and not in this checkout`),
      ...known.flatMap((name) => {
        const checksum = applied.get(name);
        const text = readFileSync(join(folder, name, 'migration.sql'), 'utf8');
        // Git can check a file out with other line endings than the one that ran.
        const same = [text, text.replaceAll('\r\n', '\n'), text.replace(/\r?\n/g, '\r\n')].some((variant) => sha256(variant) === checksum);
        return checksum === undefined || same ? [] : [`${name} was changed after it ran`];
      }),
    ],
  };
}

export function clickhouseMigrations(root: string, { migrations }: Pick<ClickHousePrint, 'migrations'>): MigrationState {
  const known = readdirSync(join(root, FOLDERS.clickhouse)).filter((name) => name.endsWith('.sql'));
  return {
    store: 'clickhouse',
    known: known.length,
    applied: new Set(migrations).size,
    pending: known.filter((name) => !migrations.includes(name)).sort(),
    problems: [...new Set(migrations)].filter((name) => !known.includes(name)).map((name) => `${name} is applied and not in this checkout`),
  };
}
