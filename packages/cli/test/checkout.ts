import { cpSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const CLICKHOUSE = 'packages/clickhouse';
/** What runs the migrations of each store. */
export const RUNNERS = {
  postgres: ['packages/database/prisma.config.ts', 'node_modules/prisma/package.json'],
  clickhouse: ['scripts/migrate.ts', 'src/client.ts', 'src/migrations.ts', 'src/event-id-migration.ts', 'src/index-repair.ts'].map(
    (file) => `${CLICKHOUSE}/${file}`,
  ),
};
export const FOLDERS = { postgres: 'packages/database/prisma/migrations', clickhouse: `${CLICKHOUSE}/migrations` };

/** Copies the files of a checkout that preflight reads, so that a test can change them. */
export function copyCheckout(from: string, to: string): void {
  for (const path of [
    'package.json',
    ...Object.values(FOLDERS),
    'scripts/clickhouse-restore-normalize.sql',
    ...RUNNERS.postgres,
    ...RUNNERS.clickhouse,
  ]) {
    mkdirSync(dirname(join(to, path)), { recursive: true });
    cpSync(join(from, path), join(to, path), { recursive: true });
  }
}
