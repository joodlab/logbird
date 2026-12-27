// Runs the installed `logbird` command on a small fictional application, then type-checks and runs what it generated
// against the installed packages. run.mjs calls it; it needs no network, key or service.
//   node tests/npm-consumer/cli.mjs <tsc of TypeScript 7> <tsc of TypeScript 6>
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(here, 'node_modules/@logbird/cli/package.json'), 'utf8'));
assert.equal(manifest.engines.node, '^22.18.0 || >=24.11.0', 'update the Node check below');
const [major, minor] = process.versions.node.split('.').map(Number);
if (!((major === 22 && minor >= 18) || (major === 24 && minor >= 11) || major > 24)) {
  console.log(`skipped: @logbird/cli does not support Node ${process.versions.node}`);
  process.exit(0);
}

const FILES = {
  // Its own workspace root, so that the command does not look at the repository around it.
  'pnpm-workspace.yaml': 'packages:\n  - .\n',
  'package.json': JSON.stringify({
    name: 'fictional-bookings',
    private: true,
    type: 'module',
    dependencies: { '@prisma/client': '7.10.1', bullmq: '6.7.14', hono: '4.13.21' },
  }),
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      target: 'es2022',
      lib: ['es2022'],
      types: ['node'],
      module: 'nodenext',
      moduleResolution: 'nodenext',
      allowImportingTsExtensions: true,
      strict: true,
      noEmit: true,
    },
    // The application itself needs a generated Prisma client. Only the files of `logbird init` are checked.
    include: ['src/logbird'],
  }),
  'prisma/schema.prisma': `model Booking {
  id     String @id
  status String
  email  String
}
`,
  'src/db.ts': `import { PrismaClient } from '@prisma/client';
export const db = new PrismaClient();
`,
  'src/app.ts': `import { Hono } from 'hono';
import { db } from './db.ts';

export const app = new Hono();
app.post('/bookings/:id/cancel', async (c) => {
  await db.booking.update({ where: { id: c.req.param('id') }, data: { status: 'cancelled' } });
  return c.body(null, 204);
});
`,
  'src/worker.ts': `import { Worker } from 'bullmq';
import { db } from './db.ts';

export const worker = new Worker('expire-bookings', async (job) => {
  await db.booking.update({ where: { id: job.data.id }, data: { status: 'expired' } });
}, { connection: {} });
`,
};
const app = join(here, '.cli-app');
rmSync(app, { recursive: true, force: true });
const write = (files) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(app, path)), { recursive: true });
    writeFileSync(join(app, path), content);
  }
};
write(FILES);

// Through the shim npm linked for `bin`, as a package script finds it.
const pathName = Object.keys(process.env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
const env = { ...process.env, [pathName]: `${join(here, 'node_modules/.bin')}${delimiter}${process.env[pathName]}` };
function logbird(status, ...args) {
  const result = spawnSync('logbird', args, { cwd: app, env, encoding: 'utf8', shell: process.platform === 'win32' });
  assert.equal(result.status, status, `logbird ${args.join(' ')} exited ${result.status}:\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

assert.equal(logbird(0, '--version').trim(), manifest.version);

const [plan] = JSON.parse(logbird(0, 'init', '--json')).apps;
assert.ok(plan.steps[0].includes(`@logbird/sdk@${manifest.version} @logbird/hono@${manifest.version} @logbird/prisma@${manifest.version}`));
assert.equal(existsSync(join(app, 'logbird.config.json')), false, 'init without --write writes nothing');
logbird(0, 'init', '--write');
assert.deepEqual(readdirSync(join(app, 'src/logbird')).sort(), [
  'actions.test.ts',
  'actions.ts',
  'client.ts',
  'hono.ts',
  'prisma-models.ts',
  'prisma.ts',
  'privacy.json',
  'worker.ts',
]);

for (const tsc of process.argv.slice(2)) execFileSync(process.execPath, [tsc, '-p', app], { stdio: 'inherit' });
execFileSync(process.execPath, ['--test', '--test-reporter=dot', join(app, 'src/logbird/actions.test.ts')], { cwd: app, stdio: 'inherit' });

// The privacy file leaves `status` for a person to decide. The baseline accepts that and the two unrecorded writes.
logbird(0, 'coverage', '--write-baseline');
logbird(0, 'coverage', '--ci');
write({
  'src/app.ts': `${FILES['src/app.ts']}app.delete('/bookings/:id', async (c) => {
  await db.booking.delete({ where: { id: c.req.param('id') } });
  return c.body(null, 204);
});
`,
});
const failed = logbird(1, 'coverage', '--ci');
assert.match(failed, /missing_coverage/);
assert.match(failed, /DELETE \/bookings\/:id/);
rmSync(app, { recursive: true, force: true });
console.log('ok: the installed logbird command writes a setup that type-checks and passes its test, and refuses a new unrecorded route');
