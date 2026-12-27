import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
/** The CLI package whose output these tests read. Set LOGBIRD_CLI to use a checkout or an unpacked tarball elsewhere. */
export const CLI = process.env.LOGBIRD_CLI ?? dirname(require.resolve('@logbird/cli/package.json'));
if (!existsSync(join(CLI, 'package.json'))) throw new Error(`@logbird/cli was not found at ${CLI}. Set LOGBIRD_CLI to its folder.`);

type Files = Record<string, string>;
export function writeFiles(dir: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}
const created: string[] = [];
/** Removes the temporary folders. A link to the CLI is removed, not followed. */
export function cleanUp(): void {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
/** A temporary folder. The name has characters that a path, a URI or a shell can get wrong. */
export function temporary(files: Files = {}): string {
  const parent = mkdtempSync(join(realpathSync.native(tmpdir()), 'logbird-coverage-'));
  created.push(parent);
  const dir = join(parent, 'Büro & co #1 [test] 100%');
  mkdirSync(dir);
  writeFiles(dir, files);
  return dir;
}
/** Links the CLI as a package manager does. */
export function installCli(dir: string): string {
  const scope = join(dir, 'node_modules', '@logbird');
  mkdirSync(scope, { recursive: true });
  symlinkSync(CLI, join(scope, 'cli'), 'junction');
  return dir;
}

/** A fictional booking service: one route records an event, one does not, and one cannot be followed. */
export const app = (name: string): Files => ({
  'package.json': JSON.stringify({ name, private: true, type: 'module', dependencies: { '@prisma/client': '7.10.1', hono: '4.13.26' } }),
  'logbird.config.json': `{
  "version": 1,
  "app": "${name}",
  "source": ["src"],
  "schema": ["prisma/schema.prisma"],
  "privacy": "privacy.json",
  "baseline": "logbird.baseline.json",
  "exclude": []
}
`,
  'privacy.json': JSON.stringify({ version: 1, models: { Booking: { capture: 'full', fields: { id: 'safe' } } } }),
  'prisma/schema.prisma': 'datasource db {\n  provider = "postgresql"\n}\nmodel Booking {\n  id     String @id\n  status String\n}\n',
  // Windows line endings.
  'src/front desk/app.ts': `import { PrismaClient } from '@prisma/client';
import { Hono } from 'hono';
import { logbird } from '@logbird/hono';
import { later } from 'some-library';

const db = new PrismaClient();
export const app = new Hono();
app.use(logbird({} as never));
app.post('/bookings', async (c) => {
  c.var.audit('booking.created', {});
  return c.body(null, 204);
});
  app.put('/bookings/:id', async (c) => {
    await db.booking.update({ where: { id: c.req.param('id') }, data: { status: 'moved' } });
    return c.body(null, 204);
  });
app.delete('/bookings/:id', later);
`.replaceAll('\n', '\r\n'),
});
export const SOURCE = join('src', 'front desk', 'app.ts');
