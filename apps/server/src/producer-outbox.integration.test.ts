import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { captureHealthSchema } from '@logbird/contracts';
import { prisma } from '@logbird/database';
import { changeAttribution, commitMetadata, compareRecord, createEvidence, reconstruct } from '@logbird/investigation';
import { collectEvidence } from '@logbird/investigation/collect';
import { createOutbox, outboxSchemaSql } from '@logbird/outbox';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { app } from './app';
import { type ImmutableFixture, immutableFixture } from './immutable-fixture';
import { generateApiKey } from './keys';
import { slowStore } from './slow-store';

// @logbird/outbox against the real ingest path. The package's own tests cover scripted faults.
const table = `logbird_outbox_${randomUUID().slice(0, 8)}`;
const readKey = generateApiKey('read');
let f: ImmutableFixture;
let server: ReturnType<typeof serve>;
let endpoint = '';

beforeAll(async () => {
  f = await immutableFixture('qa-outbox');
  await prisma.apiKey.create({ data: { projectId: f.project, name: 'QA read', kind: 'read', hash: readKey.hash, prefix: readKey.prefix } });
  // Prisma sends one statement at a time.
  for (const statement of outboxSchemaSql(table).split(/;\n/)) if (statement.trim()) await prisma.$executeRawUnsafe(statement);
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, ({ port }) => {
      endpoint = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "${table}"`);
  await f.cleanup();
}, slowStore(60_000));

/** Lets the real server store the batch, then loses its answer. */
async function answerLosingProxy() {
  const proxy = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', async () => {
      const { authorization = '' } = request.headers;
      await fetch(`${endpoint}${request.url}`, {
        method: 'POST',
        headers: { authorization, 'Content-Type': 'application/json' },
        body: Buffer.concat(chunks),
      });
      response.destroy();
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  return {
    endpoint: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => proxy.close(resolve)),
  };
}

it('delivers each committed event once and reconciles it with stored history', async () => {
  const outbox = createOutbox({ db: prisma, table, endpoint, apiKey: f.key.secret });
  const rename = (name: string, id: string, fail = false) =>
    prisma.$transaction(async (tx) => {
      await tx.project.update({ where: { id: f.project }, data: { name } });
      await outbox.enqueue(tx, {
        id,
        action: 'project.renamed',
        targets: [{ type: 'project', id: f.project }],
        changes: [{ field: 'name', after: name }],
        metadata: { ratio: 1e21, note: 'غرفة 🛏' },
      });
      if (fail) throw new Error('undone');
    });
  await rename('QA first', 'first');
  await expect(rename('QA undone', 'undone', true)).rejects.toThrow('undone');
  expect((await prisma.project.findUniqueOrThrow({ where: { id: f.project } })).name).toBe('QA first');

  // Logbird stores the event, and the producer never hears about it.
  const proxy = await answerLosingProxy();
  const lossy = createOutbox({ db: prisma, table, endpoint: proxy.endpoint, apiKey: f.key.secret });
  expect(await lossy.drain()).toMatchObject({ unsettled: 1, stopped: 'failure' });
  await proxy.close();
  expect(await f.count()).toBe(1);
  expect((await outbox.get('first'))?.state).toBe('pending');

  await prisma.$executeRawUnsafe(`UPDATE "${table}" SET available_at = now()`);
  expect(await outbox.drain()).toMatchObject({ delivered: 1, stopped: 'empty' });
  expect(await f.count()).toBe(1);
  expect(await outbox.reconcile({ readKey: readKey.secret })).toEqual({
    checked: 1,
    matched: 1,
    missing: [],
    expired: [],
    different: [],
    unverifiable: [],
    next: null,
  });
});

it('reports a real id conflict and delivers its correction', async () => {
  const outbox = createOutbox({ db: prisma, table, endpoint, apiKey: f.key.secret });
  expect((await f.post({ id: 'taken', action: 'other.producer' })).status).toBe(202);
  await outbox.enqueueStandalone({ id: 'taken', action: 'project.archived' }, { id: 'sibling', action: 'project.archived' });
  expect(await outbox.drain()).toMatchObject({ delivered: 1, rejected: 1 });
  expect(await outbox.get('taken')).toMatchObject({ state: 'rejected', rejectCode: 'duplicate_id_conflict' });
  expect(captureHealthSchema.parse(await outbox.health())).toMatchObject({ status: 'critical', rejected: { unresolved: 1 } });

  const corrected = await outbox.correct('taken', { action: 'project.archived' });
  expect(await outbox.drain()).toMatchObject({ delivered: 1 });
  expect((await outbox.health()).status).toBe('ok');

  // A receipt for something Logbird no longer returns is found, and requeueing repairs it.
  await outbox.enqueueStandalone({ id: 'vanished', action: 'project.archived' });
  await prisma.$executeRawUnsafe(`UPDATE "${table}" SET state = 'delivered', settled_at = now() WHERE id = 'vanished'`);
  expect(await outbox.reconcile({ readKey: readKey.secret })).toMatchObject({ missing: ['vanished'], different: [] });
  await outbox.requeue(['vanished', corrected]);
  await outbox.drain();
  expect(await outbox.reconcile({ readKey: readKey.secret })).toMatchObject({ checked: 4, matched: 4, missing: [] });
  // first, taken (the other producer's), sibling, the correction and vanished: requeueing a stored event added nothing.
  expect(await f.count()).toBe(5);
});

it('rebuilds a record from the commit statements its transactions stored', async () => {
  const scope = { tenant: 'biz_harbor', environment: 'production' };
  const record = { type: 'project', id: f.project };
  const outbox = createOutbox({
    db: prisma,
    table,
    endpoint,
    apiKey: f.key.secret,
    defaults: { tenant: { id: scope.tenant }, environment: scope.environment },
  });
  const rename = (version: number, before: string | undefined, after: string, fail = false) =>
    prisma.$transaction(async (tx) => {
      await tx.project.update({ where: { id: f.project }, data: { name: after } });
      const commit = { record, state: 'committed', at: new Date().toISOString(), version, changesComplete: true, omittedMeansNotSet: true };
      await outbox.enqueue(tx, {
        action: 'project.renamed',
        targets: [record],
        changes: [{ field: 'name', ...(before === undefined ? {} : { before }), after }],
        metadata: { commit: { ...commit, ...(before === undefined ? { effect: 'create' } : { previousVersion: version - 1 }) } },
      });
      if (fail) throw new Error('undone');
    });
  await rename(1, undefined, 'QA harbor');
  await expect(rename(2, 'QA harbor', 'QA never saved', true)).rejects.toThrow('undone');
  await rename(2, 'QA harbor', 'QA harbour');
  expect(await outbox.drain()).toMatchObject({ delivered: 2, rejected: 0 });

  const collected = await collectEvidence({ endpoint, readKey: readKey.secret }, { scope, records: [record] });
  expect(collected.reads.every((read) => read.complete)).toBe(true);
  const evidence = createEvidence({ ...collected, interpret: commitMetadata });
  expect(evidence.issues).toEqual([]);
  // The rolled-back rename stored no event, so nothing here can mistake it for a version.
  const { from, to, fields } = compareRecord(evidence, record, { version: '1' }, 'latest');
  expect([from, to]).toMatchObject([
    { status: 'complete', version: '1' },
    { status: 'complete', version: '2', gaps: [] },
  ]);
  expect(fields).toMatchObject([
    {
      field: 'name',
      from: { status: 'known', value: { kind: 'string', text: 'QA harbor' } },
      to: { status: 'known', value: { kind: 'string', text: 'QA harbour' } },
      changedBy: [{ version: '2' }],
    },
  ]);
});

it('attributes each change to the record and commit stated for it, or for the whole event', async () => {
  const scope = { tenant: 'biz_quay', environment: 'production' };
  const [first, second, third] = ['room_1', 'room_2', 'room_3'].map((id) => ({ type: 'room', id })) as [Room, Room, Room];
  type Room = { type: string; id: string };
  const outbox = createOutbox({
    db: prisma,
    table,
    endpoint,
    apiKey: f.key.secret,
    defaults: { tenant: { id: scope.tenant }, environment: scope.environment },
  });
  const at = new Date().toISOString();
  const whole = { state: 'committed', at, changesComplete: true, omittedMeansNotSet: true };
  const tx = (id: string, state: 'committed' | 'rolled_back' = 'committed') => ({ state, id });
  const price = (after: number, before?: number) => ({ field: 'price', ...(before === undefined ? {} : { before }), after });
  await outbox.enqueueStandalone(
    // Stated for the whole event.
    {
      id: 'whole',
      action: 'room.created',
      targets: [first],
      changes: [price(100)],
      metadata: { commit: { ...whole, record: first, version: 1, effect: 'create' } },
    },
    // Stated on each change, for two records in one transaction.
    {
      id: 'each',
      action: 'rooms.repriced',
      targets: [first, second],
      changes: [
        { ...price(120, 100), record: { ...first, version: 2 }, commit: tx('tx_2') },
        { ...price(80, 70), record: { ...second, version: 5 }, commit: tx('tx_2') },
        { ...price(1, 70), record: { ...second, version: 6 }, commit: tx('tx_3', 'rolled_back') },
      ],
    },
    // Both, in agreement: the event's statement adds what a change cannot say.
    {
      id: 'mixed',
      action: 'room.repriced',
      targets: [first],
      changes: [
        { ...price(130, 120), record: { ...first, version: 3 }, commit: tx('tx_4') },
        { field: 'note', after: 'sea view' },
      ],
      metadata: { commit: { ...whole, record: first, version: 3, previousVersion: 2 } },
    },
    // Both, naming different records.
    {
      id: 'disputed',
      action: 'room.repriced',
      targets: [second, third],
      changes: [{ ...price(60, 50), record: { ...third, version: 9 }, commit: tx('tx_5') }],
      metadata: { commit: { ...whole, record: second, version: 9 } },
    },
    // The SDK hides the value and keeps the ids. The producer hid the other record's id itself.
    {
      id: 'redacted',
      action: 'rooms.secured',
      targets: [second, third],
      changes: [
        { field: 'password', after: 'fictional-door-code', record: { ...second, version: 7 }, commit: tx('tx_6') },
        { field: 'floor', after: 4, record: { type: 'room', id: '[redacted]', version: 2 }, commit: tx('tx_6') },
      ],
    },
  );
  expect(await outbox.drain()).toMatchObject({ delivered: 5, rejected: 0 });

  const collected = await collectEvidence({ endpoint, readKey: readKey.secret }, { scope, records: [first, second, third] });
  expect(collected.reads.every((read) => read.complete)).toBe(true);
  const evidence = createEvidence({ ...collected, interpret: changeAttribution });
  const facts = (id: string) =>
    evidence.facts
      .filter((fact) => fact.eventId === id)
      .map(({ record, settlement, version, previousVersion, changes }) => ({
        record: record.id,
        settlement,
        version,
        ...(previousVersion && { previousVersion }),
        changes: changes.map(({ index }) => index),
      }));
  expect(facts('whole')).toEqual([{ record: 'room_1', settlement: 'committed', version: '1', changes: [0] }]);
  expect(facts('each')).toEqual([
    { record: 'room_1', settlement: 'committed', version: '2', changes: [0] },
    { record: 'room_2', settlement: 'committed', version: '5', changes: [1] },
    { record: 'room_2', settlement: 'rolled_back', version: '6', changes: [2] },
  ]);
  expect(facts('mixed')).toEqual([{ record: 'room_1', settlement: 'committed', version: '3', previousVersion: '2', changes: [0, 1] }]);
  expect(facts('disputed').map(({ record, settlement }) => [record, settlement])).toEqual([
    ['room_3', 'conflicting'],
    ['room_2', 'conflicting'],
  ]);
  expect(evidence.issues).toMatchObject([{ kind: 'statements_conflict', id: 'disputed' }]);
  // An id that was hidden is no statement: the change may belong to either record.
  expect(facts('redacted')).toEqual([
    { record: 'room_2', settlement: 'committed', version: '7', changes: [0] },
    { record: 'room_2', settlement: 'unknown', version: undefined, changes: [1] },
    { record: 'room_3', settlement: 'unknown', version: undefined, changes: [1] },
  ]);
  expect(JSON.stringify(collected.events)).not.toContain('fictional-door-code');

  expect(reconstruct(evidence, first, { version: '3' }).fields).toMatchObject([
    { field: 'note', status: 'known', value: { kind: 'string', text: 'sea view' } },
    { field: 'price', status: 'known', value: { kind: 'number', text: '130' } },
  ]);
  expect(reconstruct(evidence, second, { version: '7' }).fields).toContainEqual(expect.objectContaining({ field: 'password', status: 'hidden' }));
});
