import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Logbird } from '@logbird/sdk';
import { createAudit } from '@logbird/sdk/integration';
import pg from 'pg';
import { logbirdPrisma, withPrismaAudit } from '../src/index.ts';

const major = process.env.LOGBIRD_PRISMA_TEST_MAJOR;
assert.ok(major === '6' || major === '7', 'Set LOGBIRD_PRISMA_TEST_MAJOR to 6 or 7');
const { PrismaClient } = await import(pathToFileURL(resolve(process.env.LOGBIRD_PRISMA_TEST_CLIENT)).href);
const database = `logbird_prisma_test_${randomUUID().replaceAll('-', '')}`;
const url = new URL(process.env.DIRECT_URL ?? process.env.DATABASE_URL);
assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname), 'Use the shared local Postgres');
assert.equal(url.pathname, '/logbird', 'Use the local Logbird namespace as the starting connection');
url.pathname = '/postgres';
const admin = new pg.Client({ connectionString: url.href });
url.pathname = `/${database}`;
const events = [];
const failure = new Error('intentional hook rejection');
let base;
let created = false;
const options = { models: { Record: { capture: 'full' } }, client: { track: (event) => events.push(event) } };

before(async () => {
  await admin.connect();
  await admin.query(`CREATE DATABASE "${database}"`);
  created = true;
  if (major === '7') {
    const { PrismaPg } = await import('@prisma/adapter-pg');
    base = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }) });
  } else {
    base = new PrismaClient({ datasourceUrl: url.href });
  }
  const [db] = await base.$queryRaw`SELECT current_database() AS name`;
  assert.equal(db.name, database);
  await base.$executeRaw`CREATE TABLE "Record" ("id" text PRIMARY KEY, "label" text NOT NULL, "revision" integer NOT NULL DEFAULT 1)`;
  // Fails at COMMIT, after the statement itself has succeeded.
  await base.$executeRawUnsafe(`CREATE FUNCTION refuse_late() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN IF NEW.label = 'refused at commit' THEN RAISE EXCEPTION 'refused at commit'; END IF; RETURN NULL; END $$`);
  await base.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER refuse_late AFTER INSERT OR UPDATE ON "Record"
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_late()`);
});
beforeEach(async () => {
  events.length = 0;
  await base.record.deleteMany();
});
after(async () => {
  try {
    await base?.$disconnect();
  } finally {
    try {
      if (created) {
        await admin.query(`DROP DATABASE "${database}"`);
        assert.equal((await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [database])).rowCount, 0);
      }
    } finally {
      await admin.end();
    }
  }
});

const data = (id) => ({ id, label: id });
const ids = () => events.map(({ targets }) => targets?.[0]?.id);
const stored = async () => (await base.record.findMany({ orderBy: { id: 'asc' }, select: { id: true } })).map(({ id }) => id);
const commits = () => Object.fromEntries(events.map((event) => [event.targets[0].id, event.changes[0].commit.state]));
function uncertain(event) {
  for (const change of event?.changes ?? []) assert.equal(change.commit.state, 'unknown');
  assert.equal(event?.metadata?.transaction, 'uncommitted-unknown');
  assert.equal(event?.outcome, 'unknown');
}

test('a missing default key skips the strict before-read and lets the transaction commit', async () => {
  const errors = [];
  const db = base.$extends(
    logbirdPrisma({
      ...options,
      models: {},
      defaultCapture: { capture: 'full', primaryKey: 'missing' },
      readBefore: true,
      onError: (error) => errors.push(error),
    }),
  );
  await base.record.create({ data: data('original') });
  await db.$transaction((tx) => tx.record.update({ where: { id: 'original' }, data: { label: 'edited' } }));
  assert.equal((await base.record.findUniqueOrThrow({ where: { id: 'original' } })).label, 'edited');
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Record.*missing/);
  assert.equal(events.length, 1);
  assert.equal(events[0].metadata.target, 'unknown');
});

test('downgrades a resolved interactive transaction after a caught SQL error', async () => {
  const db = base.$extends(logbirdPrisma(options));
  await db.$transaction(async (tx) => {
    await tx.record.create({ data: data('aborted') });
    await assert.rejects(tx.record.create({ data: data('aborted') }), { code: 'P2002' });
  });
  assert.deepEqual(await stored(), []);
  assert.deepEqual(ids(), ['aborted']);
  uncertain(events[0]);
});

test('downgrades writes around raw savepoint rollback', async () => {
  const db = base.$extends(logbirdPrisma(options));
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SAVEPOINT audit_fixture`;
    await tx.record.create({ data: data('undone') });
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT audit_fixture');
    await tx.record.create({ data: data('survives') });
    await tx.$executeRaw`RELEASE SAVEPOINT audit_fixture`;
  });
  assert.deepEqual(await stored(), ['survives']);
  assert.deepEqual(ids(), ['undone', 'survives']);
  events.forEach(uncertain);
});

test('discards the earlier buffer when a transaction extension retries the callback', async () => {
  const native = base.$transaction;
  const retrying = base.$extends({
    client: {
      async $transaction(callback, settings) {
        try {
          await native.call(
            this,
            async (tx) => {
              await callback(tx);
              throw failure;
            },
            settings,
          );
        } catch (error) {
          if (error !== failure) throw error;
        }
        return native.call(this, callback, settings);
      },
    },
  });
  const db = retrying.$extends(logbirdPrisma(options));
  let attempt = 0;
  await db.$transaction((tx) => tx.record.create({ data: data(`attempt-${++attempt}`) }));
  assert.deepEqual(await stored(), ['attempt-2']);
  assert.deepEqual(ids(), ['attempt-2']);
});

function rejectAfterQuery(id) {
  return {
    query: {
      record: {
        async create({ args, query }) {
          const row = await query(args);
          if (args.data.id === id) throw failure;
          return row;
        },
      },
    },
  };
}

test('retains executed root writes when downstream or upstream hooks reject', async () => {
  const db = base.$extends(logbirdPrisma(options)).$extends(rejectAfterQuery('downstream'));
  const upstream = base.$extends(rejectAfterQuery('upstream')).$extends(logbirdPrisma(options));
  await assert.rejects(db.record.create({ data: data('downstream') }), failure);
  await assert.rejects(upstream.record.create({ data: data('upstream') }), failure);
  assert.deepEqual(await stored(), ['downstream', 'upstream']);
  assert.deepEqual(ids(), ['downstream', 'upstream']);
  events.forEach(uncertain);
});

test('retains committed array rows when a post-query hook rejects', async () => {
  const db = base.$extends(rejectAfterQuery('first')).$extends(logbirdPrisma(options));
  await assert.rejects(db.$transaction([db.record.create({ data: data('first') }), db.record.create({ data: data('second') })]), failure);
  assert.deepEqual(await stored(), ['first', 'second']);
  assert.deepEqual(ids(), ['first', 'second']);
  events.forEach(uncertain);
});

test('delivers late captures after commit and drops them after rollback', async () => {
  for (const rollback of [false, true]) {
    const { promise: ran, resolve: executed } = Promise.withResolvers();
    const { promise: wait, resolve: release } = Promise.withResolvers();
    const db = base.$extends(logbirdPrisma(options)).$extends({
      query: {
        record: {
          async create({ args, query }) {
            const row = await query(args);
            executed();
            await wait;
            return row;
          },
        },
      },
    });
    const id = rollback ? 'late-rollback' : 'late-commit';
    let write;
    const tx = db.$transaction(async (inner) => {
      write = Promise.resolve(inner.record.create({ data: data(id) }));
      await ran;
      if (rollback) throw failure;
    });
    try {
      if (rollback) await assert.rejects(tx, failure);
      else await tx;
      assert.equal(
        events.some((event) => event.targets?.[0]?.id === id),
        false,
      );
    } finally {
      release();
      await write;
    }
    assert.equal((await stored()).includes(id), !rollback);
    assert.equal(ids().includes(id), !rollback);
  }
});

test('resolves identity in each write scope when an outer principal commits', async () => {
  const principal = new AsyncLocalStorage();
  const client = new Logbird({ apiKey: 'fictional', endpoint: 'http://unused' });
  client.track = (event) => events.push(event);
  const audit = await createAudit(
    {
      client,
      actor: () => ({ id: principal.getStore() }),
      impersonator: () => ({ id: `support-${principal.getStore()}` }),
      tenant: () => ({ id: `tenant-${principal.getStore()}` }),
      operationId: () => `operation-${principal.getStore()}`,
      requestId: () => `request-${principal.getStore()}`,
    },
    {},
    new Request('http://fixture'),
  );
  const db = base.$extends(logbirdPrisma({ models: options.models, audit }));
  await principal.run('outer', () =>
    db.$transaction(async (tx) => {
      for (const id of ['red', 'blue']) {
        await principal.run(id, () => withPrismaAudit(audit, () => tx.record.create({ data: data(id) }), { parentEventId: `parent-${id}` }));
      }
    }),
  );
  await audit.pending();
  await client.shutdown();
  assert.deepEqual(ids(), ['red', 'blue']);
  for (const event of events) {
    const id = event.targets[0].id;
    assert.equal(event.actor.id, id);
    assert.equal(event.impersonator.id, `support-${id}`);
    assert.equal(event.tenant.id, `tenant-${id}`);
    assert.equal(event.context.operationId, `operation-${id}`);
    assert.equal(event.context.requestId, `request-${id}`);
    assert.equal(event.context.parentEventId, `parent-${id}`);
  }
});

test('rejects a second capture policy through a forwarding transaction extension', () => {
  const audited = base.$extends(logbirdPrisma(options));
  const transaction = audited.$transaction;
  const derived = audited.$extends({
    client: {
      $transaction(input, settings) {
        return transaction.call(this, input, settings);
      },
    },
  });
  const skip = logbirdPrisma({ ...options, models: { Record: { capture: 'skip' } } });
  assert.throws(() => audited.$extends(skip), /already installed/i);
  assert.throws(() => derived.$extends(skip), /already installed/i);
});

test('delivers ordinary commits and discards ordinary rollback across transaction forms', async () => {
  const db = base.$extends(logbirdPrisma(options));
  await db.$transaction((tx) => tx.record.create({ data: data('callback-commit') }));
  await assert.rejects(
    db.$transaction(async (tx) => {
      await tx.record.create({ data: data('callback-rollback') });
      throw failure;
    }),
    failure,
  );

  await db.$transaction([db.record.create({ data: data('batch-commit') })]);
  await assert.rejects(db.$transaction([db.record.create({ data: data('batch-rollback') }), db.record.create({ data: data('batch-commit') })]), {
    code: 'P2002',
  });
  assert.deepEqual(await stored(), ['batch-commit', 'callback-commit']);
  assert.deepEqual(ids(), ['callback-commit', 'batch-commit']);
  for (const event of events) {
    assert.equal(event.outcome, 'success');
    assert.equal(event.metadata.transaction, undefined);
  }
});

test('honors native Prisma 7 savepoint settlement', { skip: major !== '7' }, async () => {
  const db = base.$extends(logbirdPrisma(options));
  await db.$transaction(async (tx) => {
    await assert.rejects(
      tx.$transaction(async (inner) => {
        await inner.record.create({ data: data('savepoint-rollback') });
        throw failure;
      }),
      failure,
    );
    await tx.$transaction((inner) => inner.record.create({ data: data('savepoint-commit') }));
    assert.deepEqual(events, []);
  });
  assert.deepEqual(await stored(), ['savepoint-commit']);
  assert.deepEqual(ids(), ['savepoint-commit']);
  assert.equal(events[0].outcome, 'success');
});

test('never calls a write committed when COMMIT itself fails', async () => {
  const db = base.$extends(logbirdPrisma(options));
  const refused = (id) => ({ data: { id, label: 'refused at commit' } });
  await assert.rejects(db.$transaction((tx) => tx.record.create(refused('interactive'))));
  await assert.rejects(db.$transaction([db.record.create(refused('batch'))]));
  await assert.rejects(db.record.create(refused('root')));
  assert.deepEqual(await stored(), []);
  assert.ok(ids().includes('interactive'));
  events.forEach(uncertain);
});

test('never calls a write committed after a caught SQL error inside a savepoint', { skip: major !== '7' }, async () => {
  const db = base.$extends(logbirdPrisma(options));
  await db
    .$transaction(async (tx) => {
      await tx.record.create({ data: data('outer') });
      await tx
        .$transaction(async (inner) => {
          await inner.record.create({ data: data('inner') });
          await assert.rejects(inner.record.create({ data: data('inner') }), { code: 'P2002' });
        })
        .catch(() => undefined);
      await tx.record.create({ data: data('last') }).catch(() => undefined);
    })
    .catch(() => undefined);
  const rows = await stored();
  for (const [id, state] of Object.entries(commits())) if (state === 'committed') assert.ok(rows.includes(id), `${id} is not stored`);
  // And nothing stored went unreported.
  for (const id of rows) assert.ok(ids().includes(id), `${id} has no event`);
});

test('does not call a root write committed inside a transaction opened with raw SQL', async () => {
  let single;
  if (major === '7') {
    const { PrismaPg } = await import('@prisma/adapter-pg');
    single = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 1 }) });
  } else {
    single = new PrismaClient({ datasourceUrl: `${url.href}?connection_limit=1` });
  }
  try {
    const db = single.$extends(logbirdPrisma(options));
    await db.$executeRawUnsafe('BEGIN');
    await db.record.create({ data: data('open') });
    assert.deepEqual(await stored(), []);
    assert.deepEqual(commits(), { open: 'unknown' });
    await db.$executeRawUnsafe('ROLLBACK');
    assert.deepEqual(await stored(), []);
  } finally {
    await single.$disconnect();
  }
});

test('pairs each change with its record and the version the write returned', async () => {
  const db = base.$extends(
    logbirdPrisma({ ...options, readBefore: true, models: { Record: { capture: 'full', version: 'revision', fields: { include: ['label'] } } } }),
  );
  await db.$transaction(async (tx) => {
    for (const id of ['red', 'blue']) await tx.record.create({ data: data(id) });
    await tx.record.update({ where: { id: 'red' }, data: { label: 'crimson', revision: { increment: 1 } } });
  });
  await db.record.update({ where: { id: 'blue' }, data: { label: 'navy' }, select: { label: true } });
  await db.record.delete({ where: { id: 'red' } });
  const commit = { state: 'committed' };
  const record = (id, version) => ({ type: 'Record', id, ...(version ? { version } : {}) });
  assert.deepEqual(
    events.map(({ changes }) => changes),
    [
      [{ field: 'label', after: 'red', record: record('red', 1), commit }],
      [{ field: 'label', after: 'blue', record: record('blue', 1), commit }],
      [{ field: 'label', before: 'red', after: 'crimson', record: record('red', 2), commit }],
      [{ field: 'label', before: 'blue', after: 'navy', record: record('blue'), commit }],
      [{ field: 'label', before: 'crimson', record: record('red'), commit }],
    ],
  );
});

test('emits projected writes and returning bulk counts without changing delegate results', async () => {
  const db = base.$extends(logbirdPrisma(options));
  const select = { label: true };
  const created = await db.record.create({ data: data('provided'), select });
  const generated = await db.record.create({ data: { label: 'generated' }, select });
  const updated = await db.record.update({ where: { id: 'provided' }, data: { label: 'updated' }, select });
  const returned = await db.record.createManyAndReturn({ data: [data('bulk')], select });
  const empty = await db.record.updateManyAndReturn({ where: { id: 'missing' }, data: { label: 'missing' }, select });
  assert.deepEqual(
    [created, generated, updated, returned, empty],
    [{ label: 'provided' }, { label: 'generated' }, { label: 'updated' }, [{ label: 'bulk' }], []],
  );
  assert.deepEqual(ids(), ['provided', undefined, 'provided', undefined]);
  assert.equal(events[1].metadata.target, 'unknown');
  assert.equal(events[3].metadata.count, 1);
  assert.equal(events[3].changes, undefined);
});
