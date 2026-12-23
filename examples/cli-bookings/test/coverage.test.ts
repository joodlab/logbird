import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, it, vi } from 'vitest';
import { createDb } from '../src/db';

// Each test starts the command as a process of its own.
vi.setConfig({ testTimeout: 60_000 });

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(app, 'node_modules', '@logbird', 'cli', 'src', 'cli.ts');
const temporary = join(app, '.tmp');
afterAll(() => rmSync(temporary, { recursive: true, force: true }));

function coverage(cwd: string, ...args: string[]) {
  const { status, stdout } = spawnSync(process.execPath, [cli, 'coverage', '--json', ...args], { cwd, encoding: 'utf8' });
  return { status, app: JSON.parse(stdout).apps[0] };
}

it('matches its committed baseline', () => {
  const { status, app: found } = coverage(app, '--ci');
  expect(found.diff).toEqual({ failures: [], notices: [], resolved: [] });
  expect(status).toBe(0);
  expect(Object.fromEntries(found.items.map((item: { id: string; status: string }) => [item.id, item.status]))).toEqual({
    'route POST /api/bookings': 'instrumented',
    'route POST /api/bookings/:id/cancel': 'instrumented',
    'route POST /healthz': 'excluded',
    'route PUT /api/bookings/:id/notes': 'missing',
    'worker guest-sync': 'instrumented',
    'model Booking': 'instrumented',
    'model Guest': 'instrumented',
    'model RoomNight': 'excluded',
    'model Session': 'excluded',
  });
});

it('fails when a change adds an unrecorded write and an unclassified field', () => {
  mkdirSync(temporary, { recursive: true });
  const copy = mkdtempSync(join(temporary, 'change-'));
  for (const path of ['src', 'prisma', 'package.json', 'tsconfig.json', 'logbird.config.json', 'logbird.baseline.json'])
    cpSync(join(app, path), join(copy, path), { recursive: true });
  const edit = (path: string, from: string, to: string) => {
    const text = readFileSync(join(copy, path), 'utf8');
    expect(text).toContain(from);
    writeFileSync(join(copy, path), text.replace(from, to));
  };
  edit(
    'src/app.ts',
    '  return app;',
    "  app.delete('/api/guests/:id', async (c) => {\n    await db.guest.delete({ where: { id: c.req.param('id') } });\n    return c.body(null, 204);\n  });\n  return app;",
  );
  edit('src/bookings.ts', "      auditFor(c)('booking.cancelled', { targets: [{ type: 'booking', id }] });\n", '');
  edit('prisma/schema.prisma', '  tier     String', '  passport String?\n  tier     String');
  const { status, app: found } = coverage(copy, '--ci');
  expect(status).toBe(1);
  // The cancellation is still recorded through its Prisma write, so losing the business event is not a lost route.
  expect(found.diff.failures.map((failure: { code: string; item: string }) => [failure.code, failure.item])).toEqual([
    ['missing_coverage', 'route DELETE /api/guests/:id'],
    ['unclassified_field', 'Guest.passport'],
  ]);
});

it('has a privacy file that fits the generated Prisma client', () => {
  // The extension checks every model and field name when it is installed. No connection is opened.
  expect(() => createDb('postgresql://nobody@127.0.0.1:1/none')).not.toThrow();
});

it('is left alone by another init', () => {
  const plan = JSON.parse(execFileSync(process.execPath, [cli, 'init', '--json'], { cwd: app, encoding: 'utf8' }));
  expect(plan.apps[0].files.every((file: { action: string }) => file.action === 'keep')).toBe(true);
});
