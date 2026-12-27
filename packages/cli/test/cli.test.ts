import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_SECRET_KEYS } from '@logbird/sdk';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type CoverageReport, SECRET_FIELD } from '../src/coverage.ts';
import { maskSecrets } from '../src/files.ts';
import type { InitReport } from '../src/init.ts';
import { parsePrismaSchema } from '../src/prisma-schema.ts';
import { BOOKINGS, type Files, json, project, run } from './fixture.ts';

// Reads and writes many small files, which a busy CI runner does slowly.
vi.setConfig({ testTimeout: 30_000 });

const dirs: string[] = [];
const create = (files: Files = BOOKINGS) => {
  const dir = project(files);
  dirs.push(dir);
  return dir;
};
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const read = (dir: string, path: string) => readFileSync(join(dir, path), 'utf8');
const edit = (dir: string, path: string, change: (text: string) => string) => writeFileSync(join(dir, path), change(read(dir, path)));
function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(
    (readdirSync(dir, { recursive: true, withFileTypes: true }) as import('node:fs').Dirent[])
      .filter((entry) => entry.isFile())
      .map((entry) => [join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name), 'utf8')]),
  );
}

describe('init', () => {
  it('writes nothing without --write', () => {
    const dir = create();
    const before = snapshot(dir);
    const { code, out } = run(dir, 'init', '--show');
    expect(code).toBe(0);
    expect(out).toContain('Nothing was written.');
    expect(out).toContain('export const capture = logbird(');
    expect(snapshot(dir)).toEqual(before);
  });

  it('creates new files only, and changes nothing the second time', () => {
    const dir = create({ ...BOOKINGS, 'src/logbird/client.ts': '// mine\n' });
    const before = snapshot(dir);
    const { report } = json<InitReport>(dir, 'init', '--write');
    expect(report.apps[0]?.files.map(({ path, action }) => [path, action])).toEqual([
      ['logbird.config.json', 'create'],
      ['src/logbird/privacy.json', 'create'],
      ['src/logbird/client.ts', 'keep'],
      ['src/logbird/actions.ts', 'create'],
      ['src/logbird/hono.ts', 'create'],
      ['src/logbird/worker.ts', 'create'],
      ['src/logbird/prisma-models.ts', 'create'],
      ['src/logbird/prisma.ts', 'create'],
      ['src/logbird/actions.test.ts', 'create'],
    ]);
    const after = snapshot(dir);
    expect(after).toMatchObject(before);
    json(dir, 'init', '--write');
    expect(snapshot(dir)).toEqual(after);
  });

  it('classifies what a name shows and leaves the rest to a person', () => {
    const { report } = json<InitReport>(create(), 'init');
    const [app] = report.apps;
    const privacy = JSON.parse(app?.files.find((file) => file.path.endsWith('privacy.json'))?.content ?? '{}');
    expect(privacy.models).toEqual({
      Booking: { capture: 'full', fields: { id: 'safe', status: 'unclassified', guestId: 'safe', notes: 'personal', createdAt: 'safe' } },
      Guest: { capture: 'full', fields: { id: 'safe', email: 'personal', loyalty: 'unclassified' } },
      RoomNight: { capture: 'full', primaryKey: ['bookingId', 'date'], fields: { bookingId: 'safe', date: 'unclassified', rate: 'unclassified' } },
      Session: { capture: 'skip', reason: expect.any(String) },
    });
    expect(app?.decisions).toEqual(['Booking.status', 'Guest.loyalty', 'RoomNight.date', 'RoomNight.rate']);
    expect(app?.exclusions).toEqual([{ item: 'route POST /healthz', reason: expect.any(String) }]);
  });

  it('points at the code to change', () => {
    const steps = json<InitReport>(create(), 'init').report.apps[0]?.steps.join('\n');
    expect(steps).toContain('(src/index.ts:4)');
    expect(steps).toContain('(src/db.ts:2)');
    expect(steps).toContain('(src/worker.ts:5)');
  });

  it('leaves out the steps that are done', () => {
    const dir = create();
    run(dir, 'init', '--write');
    const steps = () => json<InitReport>(dir, 'init').report.apps[0]?.steps.join('\n') ?? '';
    expect(steps()).toContain('Rename the suggested actions');
    expect(steps()).toContain('coverage --write-baseline, and commit');

    edit(dir, 'src/logbird/privacy.json', (text) => text.replaceAll('"unclassified"', '"safe"'));
    edit(dir, 'src/logbird/actions.ts', (text) => `${text}// reviewed\n`);
    edit(dir, 'src/logbird/client.ts', (text) => `${text}// reviewed\n`);
    edit(dir, 'src/logbird/hono.ts', (text) => `${text}// reviewed\n`);
    edit(dir, 'src/index.ts', (text) =>
      text.replace('new Hono();', 'new Hono();\napp.use(capture);').replace("'hono';", "'hono';\nimport { capture } from './logbird/hono';"),
    );
    edit(dir, 'src/db.ts', (text) =>
      text
        .replace('({} as never)', '({} as never).$extends(prismaAudit)')
        .replace("client';", "client';\nimport { prismaAudit } from './logbird/prisma';"),
    );
    for (const done of ['unclassified', 'Rename', 'actor()', 'app.use(capture)', 'Extend the Prisma client', 'LOGBIRD_INGEST_KEY'])
      expect(steps()).not.toContain(done);
    expect(steps()).toContain('(src/worker.ts:5)');
  });

  it('does not tell you to overwrite a baseline', () => {
    const dir = create();
    run(dir, 'init', '--write');
    run(dir, 'coverage', '--write-baseline');
    const steps = json<InitReport>(dir, 'init').report.apps[0]?.steps.at(-1);
    expect(steps).toMatch(/^Run logbird coverage --ci\. .*only after you reviewed what changed/);
  });

  it('does not write through a link that leaves the application', () => {
    const dir = create();
    const outside = create({});
    // A junction needs no privilege on Windows, and is a normal link elsewhere.
    symlinkSync(outside, join(dir, 'src', 'logbird'), 'junction');
    const { code, error } = run(dir, 'init', '--write');
    expect(code).toBe(2);
    expect(error).toContain('through a link');
    expect(readdirSync(outside)).toEqual(['pnpm-workspace.yaml']);
  });

  it('plans one configuration per application and reads the packages it is built from', () => {
    const app = JSON.parse(BOOKINGS['package.json'] as string);
    const dir = project({
      'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - packages/*\n  - '!apps/old'\n",
      'package.json': '{"name":"root","private":true}',
      'apps/api/package.json': JSON.stringify({ name: 'api', dependencies: { hono: '4', db: 'workspace:*' } }),
      'apps/api/src/index.ts': `import { Hono } from 'hono';\nimport { save } from 'db';\nconst app = new Hono();\napp.post('/x', async (c) => { await save(); return c.text(''); });`,
      'apps/jobs/package.json': JSON.stringify({ name: 'jobs', dependencies: { bullmq: '6' } }),
      'apps/jobs/index.ts': `import { Worker } from 'bullmq';\nnew Worker('q', async () => {});`,
      'apps/old/package.json': JSON.stringify({ name: 'old', dependencies: { hono: '4' } }),
      'packages/db/package.json': JSON.stringify({
        name: 'db',
        exports: './src/index.ts',
        dependencies: { '@prisma/client': app.dependencies['@prisma/client'] },
      }),
      'packages/db/prisma/schema.prisma': 'model Room {\n  id String @id\n}\n',
      'packages/db/src/index.ts': `import { PrismaClient } from './generated/client';\nconst db = new PrismaClient();\nexport const save = () => db.room.create({ data: {} });`,
    });
    dirs.push(dir);
    const { report } = json<InitReport>(dir, 'init', '--write');
    expect(report.apps.map(({ app: name }) => name)).toEqual(['api', 'jobs']);
    expect(JSON.parse(read(dir, 'apps/api/logbird.config.json'))).toMatchObject({
      source: ['.', '../../packages/db'],
      schema: ['../../packages/db/prisma/schema.prisma'],
    });
    const items = json<CoverageReport>(dir, 'coverage').report.apps.map((item) => item.items.map(({ id, status }) => [id, status]));
    expect(items).toEqual([
      [
        ['route POST /x', 'missing'],
        ['model Room', 'missing'],
      ],
      [['worker q', 'missing']],
    ]);
    expect(json<CoverageReport>(join(dir, 'apps', 'jobs'), 'coverage').report.apps.map((item) => item.app)).toEqual(['jobs']);
    expect(json<CoverageReport>(dir, 'coverage', '--app', 'apps/api').report.apps.map((item) => item.app)).toEqual(['api']);
  });
});

describe('coverage', () => {
  let dir: string;
  beforeEach(() => {
    dir = create();
    json(dir, 'init', '--write');
  });
  const ci = (...args: string[]) => {
    const { code, report } = json<CoverageReport>(dir, 'coverage', '--ci', ...args);
    const diff = report.apps[0]?.diff;
    return {
      code,
      ok: report.ok,
      failures: diff?.failures.map(({ code: reason, item }) => `${reason} ${item}`),
      notices: diff?.notices.map(({ item }) => item),
      resolved: diff?.resolved,
    };
  };

  it('says that it read code and checked no delivery', () => {
    expect(json<CoverageReport>(dir, 'coverage').report).toMatchObject({
      evidence: 'static-code-inventory',
      deliveredEvents: 'not-checked',
      ok: true,
    });
    expect(run(dir, 'coverage').out).toContain('did not check whether any event was delivered');
  });

  it('accepts the baseline it wrote, and needs one', () => {
    expect(run(dir, 'coverage', '--ci')).toMatchObject({ code: 2, error: expect.stringContaining('--write-baseline') });
    expect(run(dir, 'coverage', '--write-baseline').code).toBe(0);
    const first = read(dir, 'logbird.baseline.json');
    expect(ci()).toEqual({ code: 0, ok: true, failures: [], notices: [], resolved: [] });
    run(dir, 'coverage', '--write-baseline');
    expect(read(dir, 'logbird.baseline.json')).toBe(first);
  });

  it('fails on new missing coverage and on new unclassified fields and models', () => {
    run(dir, 'coverage', '--write-baseline');
    edit(dir, 'src/index.ts', (text) => `${text}app.delete('/api/guests/:id', (c) => c.body(null, 204));\n`);
    edit(
      dir,
      'prisma/schema.prisma',
      (text) => `${text.replace('  loyalty ', '  passport String?\n  loyalty ')}model Invoice {\n  id String @id\n}\n`,
    );
    expect(ci()).toMatchObject({
      code: 1,
      ok: false,
      failures: ['missing_coverage route DELETE /api/guests/:id', 'unclassified_field Guest.passport', 'unclassified_field Invoice.*'],
    });
    const { code, out } = run(dir, 'coverage', '--ci');
    expect(code).toBe(1);
    expect(out).toContain('missing_coverage  route DELETE /api/guests/:id  src/index.ts:7');
  });

  it('fails when recorded coverage is lost, and reports unknown code without failing unless strict', () => {
    const record = `import { capture, auditFor } from './logbird/hono';\n`;
    edit(
      dir,
      'src/index.ts',
      (text) =>
        `${record}${text.replace("app.post('/healthz'", "app.use(capture);\napp.post('/ping', (c) => { auditFor(c)('booking.cancel', { targets: [] }); return c.text(''); });\napp.post('/healthz'")}`,
    );
    run(dir, 'coverage', '--write-baseline');
    expect(read(dir, 'logbird.baseline.json')).toContain('"route POST /ping": "instrumented"');
    edit(
      dir,
      'src/index.ts',
      (text) => `${text.replace("auditFor(c)('booking.cancel', { targets: [] });", '')}import { later } from './gone';\napp.put('/later', later);\n`,
    );
    expect(ci()).toMatchObject({ code: 1, failures: ['coverage_lost route POST /ping'], notices: ['route PUT /later'] });
    expect(ci('--strict').failures).toEqual(['coverage_lost route POST /ping', 'new_unknown route PUT /later']);
  });

  it('reports what got better, and accepts a declared exclusion', () => {
    run(dir, 'coverage', '--write-baseline');
    const item = 'route POST /api/bookings';
    edit(dir, 'logbird.config.json', (text) => {
      const config = JSON.parse(text);
      config.exclude.push({ item, reason: 'Recorded by the partner.' }, { item: 'route POST /gone', reason: 'Old.' });
      return JSON.stringify(config);
    });
    edit(dir, 'src/logbird/privacy.json', (text) => text.replaceAll('"unclassified"', '"safe"'));
    const { code, resolved } = ci();
    expect(code).toBe(0);
    expect(resolved).toEqual([item, 'Booking.status', 'Guest.loyalty', 'RoomNight.date', 'RoomNight.rate']);
    const [app] = json<CoverageReport>(dir, 'coverage').report.apps;
    expect(app?.items.find(({ id }) => id === item)).toMatchObject({ status: 'excluded', reason: 'Recorded by the partner.' });
    expect(app?.warnings).toEqual([expect.stringContaining('route POST /gone')]);
  });

  it('warns about classifications that contradict a name or the schema', () => {
    edit(dir, 'src/logbird/privacy.json', (text) =>
      text.replace('"email": "personal"', '"email": "personal", "resetToken": "safe"').replace('"id": "safe"', '"id": "personal"'),
    );
    edit(dir, 'prisma/schema.prisma', (text) => text.replace('  loyalty ', '  resetToken String?\n  loyalty '));
    const warnings = json<CoverageReport>(dir, 'coverage').report.apps[0]?.warnings.join('\n');
    expect(warnings).toContain('Booking.id is personal and part of the primary key');
    expect(warnings).toContain('Guest.resetToken is classified safe, but its name suggests a secret');
  });

  it('fails for an application without a configuration', () => {
    const plain = create();
    expect(json<CoverageReport>(plain, 'coverage', '--ci')).toMatchObject({ code: 1, report: { ok: false, apps: [{ configured: false }] } });
  });

  it.each([
    ['logbird.config.json', '{', 'is not valid JSON'],
    ['logbird.config.json', '{"version":1,"exlude":[]}', 'unknown key: exlude'],
    ['src/logbird/privacy.json', '{"version":1,"models":{"Guest":{"capture":"skip"}}}', 'needs a "reason"'],
    ['src/logbird/privacy.json', '{"version":1,"models":{"Guest":{"capture":"full","fields":{"email":"private"}}}}', 'field email must be'],
    ['logbird.baseline.json', '{"name":"something else"}', 'is not a coverage baseline'],
  ])('refuses a wrong %s (%s)', (file, content, message) => {
    writeFileSync(join(dir, file), content);
    expect(run(dir, 'coverage', '--write-baseline')).toMatchObject({ code: 2, error: expect.stringContaining(message) });
    expect(read(dir, file)).toBe(content);
  });
});

describe('secrets', () => {
  it('never prints values from .env files or credentials written in code', () => {
    // Assembled here so that no scanner takes the fixture for a real key.
    const key = ['sk', 'live', '4eC39HqLyjWDarjtT1zdp7dc'].join('_');
    const dir = create({
      ...BOOKINGS,
      'src/hooks.ts': `import { Hono } from 'hono';\nexport const hooks = new Hono();\nhooks.post('/hooks/${key}', (c) => c.text(''));\nhooks.post('/y', (c) => { send('${key}'); return c.text(''); });\nimport { send } from './gone-${key}';\n`,
      'src/broken.ts': `const = '${key}';`,
    });
    const outputs = [
      run(dir, 'init', '--show', '--write'),
      run(dir, 'init', '--json'),
      run(dir, 'coverage', '--write-baseline'),
      run(dir, 'coverage', '--json'),
    ];
    const printed =
      outputs.map(({ out, error }) => out + error).join('\n') + read(dir, 'logbird.baseline.json') + read(dir, 'src/logbird/actions.ts');
    expect(printed).toContain('/hooks/[redacted]');
    for (const secret of [key, 'doNotPrintThisValue123', 'hidden-password']) expect(printed).not.toContain(secret);
  });
  it('masks credentials and keeps ordinary names', () => {
    expect(maskSecrets('postgresql://user:pw@host/db')).toBe('postgresql://[redacted]@host/db');
    expect(maskSecrets('/hooks/9f86d081884c7d659a2feaa0c55ad015')).toBe('/hooks/[redacted]');
    for (const name of ['/api/bookings/:bookingId/cancel', 'channel-manager-availability-sync', 'POST /v1/organizations/:organizationId/members'])
      expect(maskSecrets(name)).toBe(name);
  });
  it('knows the secret names the SDK redacts', () => {
    expect(SECRET_FIELD).toEqual(DEFAULT_SECRET_KEYS);
  });
});

it('reads the parts of a Prisma schema that decide what is recorded', () => {
  const [room, stay] = parsePrismaSchema([
    {
      file: 'a.prisma',
      text: 'model Room {\n  code String @id @db.VarChar(20) // "natural" key\n  tags String[]\n  url String @default("https://x/y")\n  geo Unsupported("point")?\n  stays Stay[]\n}',
    },
    {
      file: 'b.prisma',
      text: '// model Ghost {\ntype Address {\n  city String\n}\nview Report {\n  id Int\n}\nmodel Stay {\r\n  a Int\r\n  b Int\r\n  room Room @relation(name: "r", fields: [a], references: [code])\r\n  @@id(fields: [a, b], name: "key")\r\n}',
    },
  ]);
  expect(room).toMatchObject({ name: 'Room', primaryKey: ['code'] });
  expect(room?.fields.map(({ name, type, relation, list }) => [name, type, relation, list])).toEqual([
    ['code', 'String', undefined, false],
    ['tags', 'String', undefined, true],
    ['url', 'String', undefined, false],
    ['geo', 'Unsupported', undefined, false],
    ['stays', 'Stay', 'Stay', true],
  ]);
  expect(stay).toMatchObject({ name: 'Stay', primaryKey: ['a', 'b'], file: 'b.prisma' });
  expect(stay?.fields.map(({ name, foreignKey }) => [name, foreignKey])).toEqual([
    ['a', true],
    ['b', false],
    ['room', false],
  ]);
});

it('explains wrong commands', () => {
  const dir = create({ 'package.json': '{"name":"empty"}' });
  expect(run(dir, 'deploy')).toMatchObject({ code: 2, error: expect.stringContaining('Unknown command: deploy') });
  expect(run(dir, 'coverage', '--nope').code).toBe(2);
  expect(run(dir, 'coverage', '--write')).toMatchObject({ code: 2, error: expect.stringContaining('does not apply') });
  expect(run(dir, 'init')).toMatchObject({ code: 2, error: expect.stringContaining('No supported framework') });
  expect(run(dir, '--help')).toMatchObject({ code: 0, out: expect.stringContaining('Usage: logbird') });
  expect(run(dir, '--version').out).toMatch(/^\d+\.\d+\.\d+\n$/);
});

it('runs as a program', () => {
  mkdirSync(join(import.meta.dirname, '..', '.tmp'), { recursive: true });
  const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
  expect(execFileSync(process.execPath, [cli, '--version'], { encoding: 'utf8' })).toBe(run('.', '--version').out);
});
