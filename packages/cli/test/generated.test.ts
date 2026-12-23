import { execFile } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, expect, it } from 'vitest';
import { BOOKINGS, project, run } from './fixture.ts';

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
const bin = (name: string, path: string) => join(dirname(require.resolve(`${name}/package.json`)), path);

const app = JSON.parse(BOOKINGS['package.json'] as string);
const generate = (files: Record<string, string>) => {
  const dir = project({ ...BOOKINGS, ...files, 'tsconfig.json': (BOOKINGS['tsconfig.json'] as string).replace('["src"]', '["src/logbird"]') });
  expect(run(dir, 'init', '--write').code).toBe(0);
  return dir;
};
const withVitest = generate({});
// Without vitest in the application, the generated test uses Node's own runner. Its imports name the .ts files, as the application's do.
const withNode = generate({
  'package.json': JSON.stringify({ ...app, devDependencies: {} }),
  'src/worker.ts': (BOOKINGS['src/worker.ts'] as string).replace("'./db'", "'./db.ts'"),
  'src/index.ts': (BOOKINGS['src/index.ts'] as string).replace("'./bookings'", "'./bookings.ts'"),
});
afterAll(() => [withVitest, withNode].forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// The runner below must not take this run's settings for its own.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('VITEST') && name !== 'NODE_OPTIONS'));

it.concurrent('type-checks', { timeout: 60_000 }, async () => {
  await exec(process.execPath, [bin('typescript', 'bin/tsc'), '--noEmit', '-p', withVitest], { env });
});
it.concurrent('passes its own test with vitest', { timeout: 60_000 }, async () => {
  const { stdout } = await exec(process.execPath, [bin('vitest', 'vitest.mjs'), 'run', '--root', withVitest], { env });
  expect(stdout).toMatch(/3 passed/);
});
it.concurrent('passes its own test with the Node test runner', { timeout: 60_000 }, async () => {
  const { stdout } = await exec(
    process.execPath,
    ['--import', 'tsx', '--test', '--test-reporter=tap', join(withNode, 'src/logbird/actions.test.ts')],
    { env, cwd: withNode },
  );
  expect(stdout).toMatch(/# pass 3/);
});
