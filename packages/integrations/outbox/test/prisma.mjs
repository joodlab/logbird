// Runs against a generated Prisma 6 or 7 client, like packages/integrations/prisma/test/postgres.mjs (see its README).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { logbirdPrisma } from '@logbird/prisma';
import pg from 'pg';
import { createOutbox, outboxSchemaSql } from '../src/index.ts';

const major = process.env.LOGBIRD_PRISMA_TEST_MAJOR;
assert.ok(major === '6' || major === '7', 'Set LOGBIRD_PRISMA_TEST_MAJOR to 6 or 7');
const { PrismaClient } = await import(pathToFileURL(resolve(process.env.LOGBIRD_PRISMA_TEST_CLIENT)).href);
const url = new URL(process.env.DIRECT_URL ?? process.env.DATABASE_URL);
assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname), 'Use a local Postgres');
const schema = `outbox_test_${randomUUID().replaceAll('-', '')}`;
const admin = new pg.Client({ connectionString: url.href });
const table = `${schema}.logbird_outbox`;
let prisma;

before(async () => {
  await admin.connect();
  await admin.query(
    `CREATE SCHEMA ${schema}; ${outboxSchemaSql(table)} CREATE TABLE ${schema}."Record" (id text PRIMARY KEY, label text NOT NULL, revision integer NOT NULL DEFAULT 1)`,
  );
  if (major === '7') {
    const { PrismaPg } = await import('@prisma/adapter-pg');
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }, { schema }) });
  } else {
    url.searchParams.set('schema', schema);
    prisma = new PrismaClient({ datasourceUrl: url.href });
  }
});
after(async () => {
  await prisma?.$disconnect();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

for (const extended of [false, true]) {
  test(`shares the ${extended ? 'extended ' : ''}client's interactive transaction`, async () => {
    const captured = [];
    const capture = { models: { Record: { capture: 'full' } }, client: { track: (event) => captured.push(event) } };
    const db = extended ? prisma.$extends(logbirdPrisma(capture)) : prisma;
    const outbox = createOutbox({ db, table });
    const save = (id, fail) =>
      db.$transaction(async (tx) => {
        await tx.record.create({ data: { id, label: 'fictional' } });
        await outbox.enqueue(tx, { id, action: 'record.created', metadata: { note: 'غرفة 🛏 \ud800' } });
        if (fail) throw new Error('undone');
      });
    await save(`kept-${extended}`);
    await assert.rejects(save(`undone-${extended}`, true), /undone/);
    assert.ok(await prisma.record.findUnique({ where: { id: `kept-${extended}` } }));
    assert.equal((await outbox.get(`kept-${extended}`)).state, 'pending');
    assert.equal(await outbox.get(`undone-${extended}`), null);
    await assert.rejects(outbox.enqueue(db, { action: 'record.created' }), { code: 'transaction_required' });
    // The outbox statements do not look like transaction control to the capture extension.
    assert.deepEqual(
      captured.map(({ outcome }) => outcome),
      extended ? ['success'] : [],
    );
  });
}

test('drains and reports through a Prisma client', async () => {
  const outbox = createOutbox({ db: prisma, table, endpoint: 'http://127.0.0.1:9', apiKey: 'fictional' });
  assert.equal((await outbox.drain()).stopped, 'failure');
  const { pending } = await outbox.health();
  assert.deepEqual([pending.count, pending.neverAttempted, pending.failures[0].code], [2, 0, 'ingest_request_failed']);
  assert.equal((await outbox.list({ state: 'pending' })).length, 2);
});
