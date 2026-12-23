import { realpathSync, symlinkSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';
import { applyEdits } from 'jsonc-parser';
import { afterAll, describe, expect, it } from 'vitest';
import { findCli, runCoverage } from '../src/cli.ts';
import { excludeEdits } from '../src/exclude.ts';
import { parseReport, readReport } from '../src/report.ts';
import { app, cleanUp, CLI, installCli, SOURCE, temporary, writeFiles } from './fixture.ts';

afterAll(cleanUp);

/** Finds and runs the actual CLI, as the extension does. */
async function check(folder: string) {
  const cli = findCli(folder);
  if (!cli) throw new Error('no CLI');
  return readReport(await runCoverage(cli, folder), folder);
}
const under = (dir: string, files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([path, text]) => [`${dir}/${path}`, text]));

describe('the report of the actual CLI', () => {
  it('places each write in its file, with the text of its line', async () => {
    const folder = installCli(temporary({ 'pnpm-workspace.yaml': 'packages:\n  - .\n', ...app('bookings') }));
    const [result] = await check(folder);
    const file = join(folder, SOURCE);
    const config = join(folder, 'logbird.config.json');
    expect(result?.dir).toBe(folder);
    expect(result?.findings).toEqual([
      {
        code: 'unknown',
        message: expect.stringMatching(/^route DELETE \/bookings\/:id\nNot followed: /),
        location: { file, line: 16, start: 0, end: 35 },
        writes: [],
        exclude: { config, item: 'route DELETE /bookings/:id' },
      },
      {
        code: 'missing',
        message: 'route PUT /bookings/:id\nNo audit call was found in the handler or the functions it calls.',
        location: { file, line: 12, start: 2, end: 41 },
        writes: [],
        exclude: { config, item: 'route PUT /bookings/:id' },
      },
      {
        code: 'missing',
        message: expect.stringMatching(
          /^model Booking\nWritten through a Prisma client without the Logbird extension: src\/front desk\/app\.ts:14\.$/,
        ),
        location: { file: join(folder, 'prisma', 'schema.prisma'), line: 3, start: 0, end: 15 },
        writes: [{ file, line: 13, start: 4, end: 93 }],
        exclude: { config, item: 'model Booking' },
      },
      {
        code: 'unclassified',
        message: 'Classify each field as safe, personal or secret in the privacy file: Booking.status',
        location: { file: config, line: 0, start: 0, end: 1 },
        writes: [],
      },
    ]);
    expect(result?.targets.map(({ label, status, place }) => [label, status, place])).toContainEqual([
      'booking.created',
      'instrumented',
      'src/front desk/app.ts:10',
    ]);
  });

  it('finds the workspace root above, at and below the opened folder', async () => {
    const root = installCli(
      temporary({
        'package.json': '{ "name": "root", "private": true }',
        'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
        ...under('apps/desk', app('desk')),
        ...under('apps/api', app('api')),
      }),
    );
    const [api, desk] = [join(root, 'apps', 'api'), join(root, 'apps', 'desk')];
    expect((await check(root)).map(({ dir }) => dir)).toEqual([api, desk]);
    // `apps` is no package, so the CLI reports the whole workspace.
    expect((await check(join(root, 'apps'))).map(({ dir }) => dir)).toEqual([api, desk]);
    const [only, ...others] = await check(desk);
    expect(others).toEqual([]);
    expect(only?.findings[1]?.location.file).toBe(join(desk, SOURCE));
  });

  it('reads a folder that was opened through a link', async () => {
    const root = installCli(temporary({ 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n', ...under('apps/api', app('api')) }));
    const link = join(temporary(), 'link');
    symlinkSync(join(root, 'apps', 'api'), link, 'junction');
    installCli(link);
    const [result] = await check(link);
    expect(result?.dir).toBe(join(root, 'apps', 'api'));
  });

  it.runIf(process.platform === 'win32')('keeps the drive letter and case of the opened folder', async () => {
    const folder = installCli(temporary({ 'pnpm-workspace.yaml': 'packages:\n  - .\n', ...app('bookings') }));
    const { root } = parse(folder);
    const opened = root.toLowerCase() + folder.slice(root.length).toUpperCase();
    const [result] = await check(opened);
    expect(result?.findings[1]?.location).toEqual({ file: join(opened, SOURCE), line: 12, start: 2, end: 41 });
  });

  it('shows an application without a configuration on its package.json', async () => {
    const { 'package.json': manifest = '' } = app('bookings');
    const folder = installCli(temporary({ 'pnpm-workspace.yaml': 'packages:\n  - .\n', 'package.json': manifest }));
    const [result] = await check(folder);
    expect(result?.findings).toMatchObject([
      { code: 'warning', message: expect.stringContaining('Run: logbird init'), location: { file: join(folder, 'package.json'), line: 0 } },
    ]);
  });

  it('passes on the message of a command that could not run', async () => {
    const folder = installCli(temporary({ 'pnpm-workspace.yaml': 'packages:\n  - .\n' }));
    await expect(check(folder)).rejects.toThrow(/^No application was found here\./);
  });

  it('refuses a report in another format', () => {
    expect(() => parseReport('{"schemaVersion":2,"command":"coverage","apps":[]}')).toThrow('does not read');
  });
});

describe('the exclusion', () => {
  it('is accepted by the CLI and leaves the rest of the file as it was', async () => {
    const folder = installCli(temporary({ 'pnpm-workspace.yaml': 'packages:\n  - .\n', ...app('bookings') }));
    const before = app('bookings')['logbird.config.json'] ?? '';
    const item = 'route PUT /bookings/:id';
    const once = applyEdits(before, excludeEdits(before, item, 'A "test" move.'));
    expect(JSON.parse(once)).toEqual({ ...JSON.parse(before), exclude: [{ item, reason: 'A "test" move.' }] });
    expect(once.split('\n').slice(0, 7)).toEqual(before.split('\n').slice(0, 7));
    const twice = applyEdits(once, excludeEdits(once, 'model Booking', 'Kept elsewhere.'));
    writeFiles(folder, { 'logbird.config.json': twice });
    const [result] = await check(folder);
    expect(result?.findings.map(({ code }) => code)).toEqual(['unknown', 'unclassified']);
  });

  it('keeps tabs and Windows line endings', () => {
    const tabs = '{\r\n\t"exclude": []\r\n}\r\n';
    const text = applyEdits(tabs, excludeEdits(tabs, 'model A', 'B'));
    expect(text).toBe('{\r\n\t"exclude": [\r\n\t\t{\r\n\t\t\t"item": "model A",\r\n\t\t\t"reason": "B"\r\n\t\t}\r\n\t]\r\n}\r\n');
  });
});

describe('the CLI process', () => {
  it('is the nearest installed one', () => {
    const root = installCli(temporary({ 'apps/api/package.json': '{}' }));
    expect(realpathSync(dirname(dirname(findCli(join(root, 'apps', 'api')) ?? '')))).toBe(realpathSync(CLI));
    expect(findCli(temporary())).toBeUndefined();
  });

  it('gets none of the editor’s environment variables and can be cancelled', async () => {
    const folder = temporary({ 'env.mjs': 'console.log(Object.keys(process.env).join())', 'wait.mjs': 'setInterval(() => {}, 1000)' });
    process.env.LOGBIRD_INGEST_KEY = 'fictional';
    try {
      expect(await runCoverage(join(folder, 'env.mjs'), folder)).not.toContain('LOGBIRD_INGEST_KEY');
    } finally {
      delete process.env.LOGBIRD_INGEST_KEY;
    }
    const controller = new AbortController();
    const waiting = runCoverage(join(folder, 'wait.mjs'), folder, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toThrow();
  });
});
