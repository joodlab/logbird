import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import type { CoverageReport, Status } from '../src/coverage.ts';
import { type Files, json, project } from './fixture.ts';

const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const SCHEMA = `model Booking {
  id     String @id
  status String
  nights Night[]
}
model Night {
  id        String  @id
  bookingId String
  booking   Booking @relation(fields: [bookingId], references: [id])
}
`;
const CONFIG = {
  version: 1,
  app: 'fictional',
  source: ['.'],
  schema: ['schema.prisma'],
  privacy: 'privacy.json',
  baseline: 'logbird.baseline.json',
  exclude: [],
};
const PRIVACY = {
  version: 1,
  models: {
    Booking: { capture: 'full', fields: { id: 'safe', status: 'safe' } },
    Night: { capture: 'skip', reason: 'Recorded with its booking.' },
  },
};
function inspect(files: Files) {
  const dir = project({
    'package.json': JSON.stringify({ name: 'fictional', dependencies: { hono: '4', '@prisma/client': '7', bullmq: '6' } }),
    'schema.prisma': SCHEMA,
    'logbird.config.json': JSON.stringify(CONFIG),
    'privacy.json': JSON.stringify(PRIVACY),
    ...files,
  });
  dirs.push(dir);
  const [app] = json<CoverageReport>(dir, 'coverage').report.apps;
  if (!app) throw new Error('no application');
  return app;
}
/** Statuses by item, leaving out models nobody writes. */
const statuses = (files: Files): Record<string, Status> =>
  Object.fromEntries(
    inspect(files)
      .items.filter((item) => item.kind !== 'model' || item.status !== 'no-writes')
      .flatMap((item) => (item.status === 'excluded' ? [] : [[item.id, item.status]])),
  );

const SETUP = `import { Hono } from 'hono';
import { logbird } from '@logbird/hono';
import { client } from './client';
export const app = new Hono();
app.use(logbird({ client }));
`;
const CLIENT = `import { Logbird } from '@logbird/sdk';\nexport const client = new Logbird({});\n`;
const route = (body: string, more: Files = {}) => statuses({ 'client.ts': CLIENT, 'app.ts': SETUP + body, ...more });

describe('handlers that record', () => {
  it.each([
    ['c.var.audit', `app.post('/x', (c) => { c.var.audit('x.done'); return c.text(''); });`],
    ["c.get('audit')", `app.post('/x', (c) => { c.get('audit')('x.done'); return c.text(''); });`],
    ['a destructured audit', `app.post('/x', (c) => { const { audit } = c.var; audit('x.done'); return c.text(''); });`],
    ['client.track', `app.post('/x', (c) => { client.track({ action: 'x.done' }); return c.text(''); });`],
    [
      'a function that receives the audit',
      `const save = (audit, id) => audit('x.done');\napp.post('/x', async (c) => { await save(c.var.audit, 1); return c.text(''); });`,
    ],
    ['a callback a library runs', `app.post('/x', (c) => { [1].forEach(() => c.var.audit('x.done')); return c.text(''); });`],
    ['a handler inside a library wrapper', `import { wrap } from 'some-library';\napp.post('/x', wrap(async (c) => { c.var.audit('x.done'); }));`],
    [
      'one of two implementations',
      `const live = { save: (c) => c.var.audit('x.done') };\nconst dry = { save: () => {} };\nconst store = process.env.DRY ? dry : live;\napp.post('/x', (c) => { store.save(c); return c.text(''); });`,
    ],
    [
      'a step of a list',
      `const steps = [{ run: () => {} }, { run: (c) => c.var.audit('x.done') }];\napp.post('/x', async (c) => { for (const { run } of steps) await run(c); return c.text(''); });`,
    ],
    [
      'the second callback given to the same helper',
      `const timed = (run) => run();\napp.post('/x', (c) => { timed(() => fetch('/')); timed(() => c.var.audit('x.done')); return c.text(''); });`,
    ],
    [
      'a later handler of the same path',
      `app.post('/x', async (c, next) => { await next(); });\napp.post('/x', (c) => { c.var.audit('x.done'); return c.text(''); });`,
    ],
  ])('%s', (_name, body) => {
    expect(route(body)).toEqual({ 'route POST /x': 'instrumented' });
  });

  it('through a typed helper and a class in other files', () => {
    const files = {
      'audit.ts': `import { typedAudit } from '@logbird/sdk/integration';\nexport const auditFor = (c) => typedAudit(c.var.audit, {});`,
      'service.ts': `export class Rooms { constructor(private readonly log) {} async close(audit) { this.finish(audit); } finish(audit) { audit('room.closed'); } }\nexport const rooms = new Rooms(console);`,
    };
    const body = `import { auditFor } from './audit';\nimport { rooms } from './service';\napp.post('/x', async (c) => { await rooms.close(auditFor(c)); return c.text(''); });`;
    expect(route(body, files)).toEqual({ 'route POST /x': 'instrumented' });
  });

  it('through a dependency given to a route factory', () => {
    const files = {
      'rooms.ts': `import { Hono } from 'hono';\nexport function roomRoutes(deps) { const rooms = new Hono(); rooms.delete('/:id', (c) => { deps.log.track({ action: 'room.deleted' }); return c.text(''); }); return rooms; }`,
    };
    expect(route(`import { roomRoutes } from './rooms';\napp.route('/rooms', roomRoutes({ log: client }));`, files)).toEqual({
      'route DELETE /rooms/:id': 'instrumented',
    });
  });
});

describe('handlers that do not', () => {
  it('reports a handler it could read as missing', () => {
    expect(route(`const save = () => fetch('https://example.com');\napp.post('/x', async (c) => { await save(); return c.text(''); });`)).toEqual({
      'route POST /x': 'missing',
    });
  });
  it('does not count a function that is defined and never called', () => {
    expect(route(`app.post('/x', (c) => { const later = () => c.var.audit('x.done'); return c.text(''); });`)).toEqual({
      'route POST /x': 'missing',
    });
  });
  it('does not count reading an audit helper', () => {
    expect(route(`app.post('/x', async (c) => { await c.var.audit.pending(); return c.text(''); });`)).toEqual({ 'route POST /x': 'missing' });
  });
  it.each([
    ['an import that does not resolve', `import { save } from './gone';\napp.post('/x', async (c) => { await save(); return c.text(''); });`],
    ['a service set outside the source', `app.post('/x', async (c) => { await c.var.rooms.close(); return c.text(''); });`],
    ['a handler from a library', `import { handler } from 'some-library';\napp.post('/x', handler());`],
    [
      'a method chosen at run time',
      `class Rooms { close() {} }\nconst rooms = new Rooms();\napp.post('/x', (c) => { rooms[c.req.query('a')](); return c.text(''); });`,
    ],
  ])('reports %s as unknown, with the reason', (_name, body) => {
    const app = inspect({ 'client.ts': CLIENT, 'app.ts': SETUP + body });
    const item = app.items.find(({ id }) => id === 'route POST /x');
    expect(item?.status).toBe('unknown');
    expect(item?.notes.join('')).toMatch(/Not followed: ./);
  });
  it('does not trust c.var.audit without the middleware', () => {
    expect(
      statuses({
        'app.ts': `import { Hono } from 'hono';\nconst app = new Hono();\napp.post('/x', (c) => { c.var.audit('x.done'); return c.text(''); });`,
      }),
    ).toEqual({
      'route POST /x': 'unknown',
    });
  });
});

describe('routes', () => {
  it('reads chains, base paths, mounts, method lists and OpenAPI routes, and leaves reads out', () => {
    const files = {
      'rooms.ts': `import { Hono } from 'hono';\nexport default new Hono().get('/', (c) => c.text('')).post('/', (c) => c.text('')).patch('/:id', (c) => c.text(''));`,
      'open.ts': `import { createRoute, OpenAPIHono } from '@hono/zod-openapi';\nexport const open = new OpenAPIHono();\nconst close = createRoute({ method: 'put', path: '/rooms/{id}/close' });\nopen.openapi(close, (c) => c.text(''));`,
    };
    const body = `import rooms from './rooms';\nimport { open } from './open';\nconst api = new Hono().basePath('/v1');\napi.route('/rooms', rooms);\napp.route('/api', api);\napp.route('/', open);\napp.on(['GET', 'DELETE'], ['/a', '/b'], (c) => c.text(''));\napp.all('/any', (c) => c.text(''));`;
    expect(Object.keys(route(body, files))).toEqual([
      'route ALL /any',
      'route DELETE /a',
      'route DELETE /b',
      'route PATCH /api/v1/rooms/:id',
      'route POST /api/v1/rooms',
      'route PUT /rooms/:id/close',
    ]);
  });
  it('reports what it cannot read', () => {
    const body = `import other from './gone';\napp.route('/other', other);\napp.mount('/legacy', (request) => fetch(request));\nconst path = process.env.PATH_PREFIX;\napp.post(path + '/x', (c) => c.text(''));`;
    expect(route(body, { 'broken.ts': 'const = ;' })).toEqual({
      'file broken.ts': 'unknown',
      'mount /legacy app.ts': 'unknown',
      'mount /other app.ts': 'unknown',
      'route POST /<dynamic>': 'missing',
    });
  });
  it('does not list an app again because a test harness mounts it', () => {
    const files = {
      'harness.ts': `import { Hono } from 'hono';\nimport { app } from './app';\nexport const replicas = [new Hono().route('/', app), new Hono().route('/', app)];`,
    };
    expect(route(`app.post('/x', (c) => c.text(''));`, files)).toEqual({ 'route POST /x': 'missing' });
  });
  it('keeps the same path of two servers apart', () => {
    const second = `import { Hono } from 'hono';\nconst admin = new Hono();\nadmin.post('/x', (c) => c.text(''));`;
    expect(route(`app.post('/x', (c) => { c.var.audit('x.done'); return c.text(''); });`, { 'second.ts': second })).toEqual({
      'route POST /x': 'instrumented',
      'route POST /x [second.ts]': 'missing',
    });
  });
});

describe('workers', () => {
  it('follows processors and says when it cannot', () => {
    const worker = `import { Worker } from 'bullmq';
import { jobAudit } from '@logbird/sdk/integration';
import { client } from './client';
const QUEUE = 'rooms';
new Worker(QUEUE, async (job) => { const audit = jobAudit({ client, job }); audit('rooms.synced'); });
new Worker('silent', async () => {});
new Worker('sandboxed', './processor.js');
new Worker(process.env.QUEUE, async () => {});`;
    expect(statuses({ 'client.ts': CLIENT, 'worker.ts': worker })).toEqual({
      'worker <dynamic> [worker.ts]': 'missing',
      'worker rooms': 'instrumented',
      'worker sandboxed': 'unknown',
      'worker silent': 'missing',
    });
  });
});

describe('Prisma models', () => {
  const extended = `import { PrismaClient } from './generated/client';
import { logbirdPrisma } from '@logbird/prisma';
import { client } from './client';
import privacy from './privacy.json' with { type: 'json' };
const toModels = (models) => Object.fromEntries(Object.entries(models));
export const base = new PrismaClient();
export const db = globalThis.db ?? base.$extends(logbirdPrisma({ client, models: toModels(privacy.models) }));
`;
  const model = (body: string, setup = extended) =>
    statuses({ 'client.ts': CLIENT, 'db.ts': setup, 'write.ts': `import { base, db } from './db';\n${body}` });

  it('counts writes through the extended client, also in a transaction', () => {
    expect(model(`await db.$transaction(async (tx) => { await tx.booking.update({ data: {} }); });`)).toEqual({ 'model Booking': 'instrumented' });
  });
  it('reports one write that goes around the extension', () => {
    expect(model(`await db.booking.create({ data: {} });\nawait base.booking.delete({});`)).toEqual({ 'model Booking': 'missing' });
  });
  it('reads a policy written in code', () => {
    const literal = (capture: string) => extended.replace('toModels(privacy.models)', `{ Booking: { capture: '${capture}' } }`);
    expect(model(`await db.booking.create({ data: {} });`, literal('summary'))).toEqual({ 'model Booking': 'instrumented' });
    expect(model(`await db.booking.create({ data: {} });`, literal('skip'))).toEqual({ 'model Booking': 'missing' });
  });
  it('is unknown when the client or the policy cannot be read', () => {
    expect(model(`export const save = (ctx) => ctx.db.booking.create({ data: {} });`)).toEqual({ 'model Booking': 'unknown' });
    expect(model(`await db.booking.create({ data: {} });`, extended.replace('toModels(privacy.models)', 'loadModels()'))).toEqual({
      'model Booking': 'unknown',
    });
  });
  it('ignores a library whose property has the name of a model', () => {
    expect(statuses({ 'pay.ts': `import Partner from 'partner-api';\nconst partner = new Partner();\nawait partner.booking.create({});` })).toEqual(
      {},
    );
  });
  it('reports nested writes and raw SQL', () => {
    const config = JSON.stringify(CONFIG);
    const app = inspect({
      'client.ts': CLIENT,
      'db.ts': extended,
      'logbird.config.json': config,
      'privacy.json': JSON.stringify({ version: 1, models: { ...PRIVACY.models, Night: { capture: 'summary' } } }),
      'write.ts':
        "import { db } from './db';\nawait db.booking.update({ data: { nights: { create: [{}] } } });\nawait db.$executeRaw`DELETE FROM x`;\nawait db.$queryRaw`SELECT 1`;",
    });
    expect(Object.fromEntries(app.items.map((item) => [item.id, item.status]))).toEqual({
      'model Booking': 'instrumented',
      'model Night': 'missing',
      'raw SQL write.ts': 'unknown',
    });
  });
  it('credits a route for Prisma writes only inside withPrismaAudit', () => {
    const body = (write: string) =>
      `import { withPrismaAudit } from '@logbird/prisma';\nimport { db } from './db';\nconst save = () => db.booking.update({ data: {} });\napp.post('/x', async (c) => { await ${write}; return c.text(''); });`;
    expect(route(body('withPrismaAudit(c.var.audit, () => save())'), { 'db.ts': extended })).toMatchObject({ 'route POST /x': 'instrumented' });
    expect(route(body('save()'), { 'db.ts': extended })).toMatchObject({ 'route POST /x': 'missing' });
  });
});

it('stops on code that calls itself', () => {
  const loop = `export const a = (n) => (n ? b(n) : a(n - 1));\nexport function b(n) { return a(n) ?? b(n - 1); }\nexport const c = d;\nconst d = c;\nlet state = { open: false };\nstate = { ...state, open: true };\nexport const read = () => state.open();`;
  expect(
    route(`import { a, c as looped, read } from './loop';\napp.post('/x', (c) => { a(3); looped(); read(); return c.text(''); });`, {
      'loop.ts': loop,
    }),
  ).toEqual({
    'route POST /x': 'missing',
  });
});

it('names frameworks whose writes it does not read', () => {
  const app = inspect({ 'package.json': JSON.stringify({ name: 'fictional', dependencies: { nuxt: '4', 'node-cron': '4' } }) });
  expect(app.items.filter((item) => item.kind === 'gap').map((item) => [item.id, item.status])).toEqual([
    ['framework nuxt', 'unknown'],
    ['framework other-jobs', 'unknown'],
  ]);
});
