import { read } from '@logbird/clickhouse';
import { prisma } from '@logbird/database';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { clickhouse } from './clickhouse';
import { type ImmutableFixture, immutableFixture } from './immutable-fixture';

let f: ImmutableFixture;
const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
beforeAll(async () => {
  f = await immutableFixture('qa-ingest-policy');
  await prisma.project.update({ where: { id: f.project }, data: { retentionDays: 7 } });
});
afterAll(async () => {
  await f?.cleanup();
}, 240_000);

it('warns on public ingest and retries without rewriting or rejecting an expired event or reserved source', async () => {
  const event = { id: 'old', action: 'doc.sent', source: 'logbird-test', occurredAt: old };
  const current = { id: 'current', action: 'doc.sent', source: 'client-logbird-test' };
  for (const replica of [0, 1]) {
    const response = await f.post([current, event], replica);
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      accepted: 2,
      rejected: [],
      warnings: [
        { index: 1, code: 'outside_retention', reason: expect.stringContaining('7-day') },
        { index: 1, code: 'reserved_source', reason: expect.stringContaining('integration setup') },
      ],
    });
  }
  const rows = await read<{ source: string; payload: string }>(
    clickhouse,
    "SELECT source, payload FROM events WHERE project_id={p:String} AND event_id='old'",
    { p: f.project },
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]?.source).toBe(event.source);
  expect(JSON.parse(rows[0]!.payload)).toEqual(event);
  const conflict = await f.post({ ...event, action: 'doc.changed' });
  expect(await conflict.json()).toMatchObject({ accepted: 0, rejected: [{ code: 'duplicate_id_conflict' }], warnings: [] });
});

it('only warns for settled events in a partial response', async () => {
  const held = { id: 'held', action: 'doc.sent', source: 'logbird-qa', occurredAt: old };
  await f.pending(held);
  const response = await f.post([held, { id: 'sibling', action: 'doc.sent', occurredAt: old }]);
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { details: { indices: [0], warnings: [{ index: 1, code: 'outside_retention' }] } } });
});

it('does not warn about the console’s own test event', async () => {
  await f.authorize();
  const response = await f.management(`/api/projects/${f.project}/test-event`, 'POST');
  expect(response.status).toBe(202);
  expect(await response.json()).toMatchObject({ accepted: 1, warnings: [] });
});

it('isolates deeply nested event metadata from its healthy sibling through the HTTP route (#199)', async () => {
  const nested = '['.repeat(20_000) + '0' + ']'.repeat(20_000);
  const body = `[{"id":"deep","action":"doc.sent","metadata":{"data":${nested}}},{"id":"normal","action":"doc.sent"}]`;
  for (const replica of f.replicas) {
    const response = await replica.request('/v1/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${f.key.secret}` },
      body,
    });
    expect(response.status).toBe(202);
    const answer = await response.json();
    // JSON.stringify's nesting limit varies by Node version.
    if (answer.accepted === 2) expect(answer).toMatchObject({ ids: ['deep', 'normal'], rejected: [] });
    else expect(answer).toMatchObject({ accepted: 1, ids: ['normal'], rejected: [{ index: 0, code: 'invalid_event' }] });
  }
});
