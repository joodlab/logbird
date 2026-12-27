import { randomUUID } from 'node:crypto';
import { type EventInput, encodeRecordPair } from '@logbird/contracts';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { alertEvidence, alertGroups, alertMinutes, hasArrivalsBefore } from './alerts';
import { createClickHouseClient, createMaintenanceClickHouseClient, insertEvents } from './client';
import { normalizeEvent } from './normalize';
import { purgeProject } from './queries';

const ch = createClickHouseClient();
const project = `qa-alerts-${randomUUID()}`;
const to = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 60_000);
const ago = (minutes: number) => new Date(+to - minutes * 60_000);
const row = (id: string, receivedAt: Date, event: Partial<EventInput> = {}, projectId = project) => {
  const normalized = normalizeEvent({ id, action: 'auth.failed', occurredAt: receivedAt.toISOString(), ...event }, { projectId, receivedAt });
  if (!normalized.ok) throw new Error(normalized.reason);
  return normalized.row;
};
const target = { type: 'record:a', id: 'b\\c' };

beforeAll(async () => {
  await insertEvents(ch, [
    row('edge', to),
    row('newest', new Date(+to - 1), { actor: { id: 'one' }, targets: [target, target] }),
    row('one', ago(1), { actor: { id: 'one' } }),
    row('three', ago(3), { actor: { id: 'two' } }),
    row('burst-1', ago(20), { actor: { id: 'burst' } }),
    row('burst-2', ago(21), { actor: { id: 'burst' } }),
    row('burst-3', ago(22), { actor: { id: 'burst' } }),
    row('imported', ago(1), { occurredAt: ago(1500).toISOString() }),
    row('other-action', ago(1), { action: 'auth.succeeded' }),
    row('foreign', ago(1), {}, `${project}-foreign`),
  ]);
});
afterAll(async () => {
  const maintenance = createMaintenanceClickHouseClient();
  try {
    await purgeProject(maintenance, project);
    await purgeProject(maintenance, `${project}-foreign`);
  } finally {
    await Promise.all([ch.close(), maintenance.close()]);
  }
}, 180_000);

it('reads several filters in one scan, each over its own range, without imports, other projects or the open end', async () => {
  const [failed, recent, any, none] = await alertMinutes(
    ch,
    project,
    [
      { q: 'action:auth.failed', from: ago(10) },
      { q: 'action:auth.failed', from: ago(1) },
      { q: '', from: ago(10) },
      { q: 'action:"it\'s {f0_none}"', from: ago(10) },
    ],
    to,
  );
  expect(failed).toEqual([
    { age: 0, count: 2, lastReceivedAt: new Date(+to - 1) },
    { age: 2, count: 1, lastReceivedAt: ago(3) },
  ]);
  expect(recent?.map(({ count }) => count)).toEqual([2]);
  expect(any?.map(({ count }) => count)).toEqual([3, 1]);
  expect(none).toEqual([]);
});

it('groups above the limit, keeps asked-for groups, and slides over missed minutes', async () => {
  const input = { q: 'action:auth.failed', groupBy: 'actor' as const, windowMinutes: 5, value: 1, sinceMinutes: 1, keep: [] };
  expect(await alertGroups(ch, project, input, to)).toEqual([{ key: 'one', count: 2, peak: 2 }]);
  expect(await alertGroups(ch, project, { ...input, keep: ['two'] }, to)).toEqual([
    { key: 'two', count: 1, peak: 1 },
    { key: 'one', count: 2, peak: 2 },
  ]);
  expect(await alertGroups(ch, project, { ...input, sinceMinutes: 30 }, to)).toEqual([
    { key: 'burst', count: 0, peak: 3 },
    { key: 'one', count: 2, peak: 2 },
  ]);
  // The same target twice in one event is one match, under the key that record: search reads.
  const key = encodeRecordPair(target.type, target.id);
  expect(await alertGroups(ch, project, { ...input, groupBy: 'target', value: 0 }, to)).toEqual([{ key, count: 1, peak: 1 }]);
  const [found] = await alertMinutes(ch, project, [{ q: `record:${JSON.stringify(key)}`, from: ago(5) }], to);
  expect(found?.map(({ count }) => count)).toEqual([1]);
});

it('returns the newest events and when the matches occurred', async () => {
  const range = { from: ago(10), to };
  const all = await alertEvidence(ch, project, { q: 'action:auth.failed' }, range);
  expect(all.get('')).toEqual({ eventIds: ['newest', 'one', 'three'], from: ago(3), to });
  const grouped = await alertEvidence(ch, project, { q: '', groupBy: 'actor', keys: ['two'] }, range);
  expect([...grouped]).toEqual([['two', { eventIds: ['three'], from: ago(3), to: new Date(+ago(3) + 1) }]]);
  expect(await hasArrivalsBefore(ch, project, ago(21))).toBe(true);
  expect(await hasArrivalsBefore(ch, project, ago(22))).toBe(false);
});
