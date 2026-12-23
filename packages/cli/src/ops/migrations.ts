import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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

export function postgresMigrations(root: string, { migrations }: Pick<PostgresPrint, 'migrations'>): MigrationState {
  const folder = join(root, 'packages', 'database', 'prisma', 'migrations');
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
  const known = readdirSync(join(root, 'packages', 'clickhouse', 'migrations')).filter((name) => name.endsWith('.sql'));
  return {
    store: 'clickhouse',
    known: known.length,
    applied: new Set(migrations).size,
    pending: known.filter((name) => !migrations.includes(name)).sort(),
    problems: [...new Set(migrations)].filter((name) => !known.includes(name)).map((name) => `${name} is applied and not in this checkout`),
  };
}
