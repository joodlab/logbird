import { randomUUID } from 'node:crypto';
import { formatChangeTerm } from '@logbird/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// The console's translator (alias-free, so importable here) is what this parity test proves against real ClickHouse.
import { translateQueryToSql } from '../../../apps/app/src/lib/query-translate';
import { type ClickHouseClient, createClickHouseClient, insertEvents } from './client';
import { normalizeEvent } from './normalize';
import { exportEvents, facets, purgeProject, searchEvents } from './queries';
import { validateSql } from './sql-guard';

const MARKUP = 'a "quoted" \\ (value) * end*';

describe.runIf(process.env.CLICKHOUSE_URL)('change.before and change.after on real ClickHouse', () => {
  let ch: ClickHouseClient;
  const projectId = `change-pair-${randomUUID()}`;
  const now = new Date();
  const range = { from: new Date(now.getTime() - 1000).toISOString(), to: new Date(now.getTime() + 1000).toISOString() };
  const fixtures = [
    { id: 'published', changes: [{ field: 'status', before: 'DRAFT', after: 'PUBLISHED' }] },
    {
      // status and PUBLISHED on different changes: the independent terms match it, the pair must not.
      id: 'crossed',
      changes: [
        { field: 'status', before: 'DRAFT', after: 'REVIEW' },
        { field: 'label', before: '', after: 'PUBLISHED' },
      ],
    },
    {
      // One field changed on two records.
      id: 'two-rooms',
      targets: [
        { type: 'room', id: '1' },
        { type: 'room', id: '2' },
      ],
      changes: [
        {
          field: 'status',
          before: 'DRAFT',
          after: 'REVIEW',
          record: { type: 'room', id: '1', version: 4 },
          commit: { state: 'committed', id: 'tx' },
        },
        { field: 'status', before: 'REVIEW', after: 'PUBLISHED', record: { type: 'room', id: '2' } },
      ],
    },
    {
      id: 'values',
      changes: [
        { field: 'price', before: 10, after: 12.5 },
        { field: 'title:ar', before: null, after: 'مرحبا 🪴' },
        { field: 'note', after: MARKUP },
        { field: 'cleared', before: 'x', after: '' },
      ],
    },
    { id: 'none' },
  ];

  beforeAll(async () => {
    ch = createClickHouseClient();
    await insertEvents(
      ch,
      fixtures.map((fixture) => {
        const normalized = normalizeEvent({ action: 'page.updated', occurredAt: now.toISOString(), ...fixture }, { projectId, receivedAt: now });
        if (!normalized.ok) throw new Error('Invalid change fixture');
        return normalized.row;
      }),
    );
  }, 60_000);
  afterAll(async () => {
    await purgeProject(ch, projectId);
    await ch.close();
  }, 60_000);

  const ids = async (q: string) => (await searchEvents(ch, projectId, { ...range, limit: 50, order: 'asc', q })).data.map(({ id }) => id).sort();
  // The guard first, as SQL mode runs it, then the accepted expression. The restricted reader has its own tests.
  const sqlIds = async (sql: string) => {
    const query = `SELECT event_id FROM events WHERE project_id = {project:String} AND (${await validateSql(ch, sql)}) ORDER BY event_id`;
    const result = await ch.query({ query, query_params: { project: projectId }, format: 'JSONEachRow' });
    return (await result.json<{ event_id: string }>()).map((row) => row.event_id);
  };

  it.each([
    ['change.after:status:PUBLISHED', ['published', 'two-rooms']],
    ['changes.field:status changes.after:PUBLISHED', ['crossed', 'published', 'two-rooms']],
    ['change.before:status:DRAFT', ['crossed', 'published', 'two-rooms']],
    // Each term is paired on its own, so two terms can be met by two changes of the same field.
    ['change.before:status:DRAFT change.after:status:PUBLISHED', ['published', 'two-rooms']],
    ['-change.after:status:PUBLISHED', ['crossed', 'none', 'values']],
    ['change.after:(status:REVIEW OR price:12.5)', ['crossed', 'two-rooms', 'values']],
    ['change.after:status:PUB*', ['published', 'two-rooms']],
    ['change.after:"status:REV*"', ['crossed', 'two-rooms']],
    ['change.after:status:*', ['crossed', 'published', 'two-rooms']],
    ['change.after:cleared:*', []],
    ['change.after:cleared:', ['values']],
    [String.raw`change.after:status:PUB\*`, []],
    ['change.after:status:published', []],
    ['change.after:Status:PUBLISHED', []],
    ['change.before:price:10', ['values']],
    [formatChangeTerm('change.before', 'title:ar', 'null'), ['values']],
    [formatChangeTerm('change.after', 'title:ar', 'مرحبا 🪴'), ['values']],
    [formatChangeTerm('change.after', 'note', MARKUP), ['values']],
    // Only the event is known to hold both: which record became PUBLISHED is in changes[].record, not in the query.
    ['record:room:1 change.after:status:PUBLISHED', ['two-rooms']],
  ])('%s, in both modes', async (q, expected) => {
    expect(await ids(q)).toEqual(expected);
    const sql = translateQueryToSql(q);
    expect(sql).not.toBeNull();
    expect(await sqlIds(sql as string)).toEqual(expected);
  });

  it('pairs both sides of one change in SQL mode', async () => {
    const sql = "arrayExists((f, b, a) -> f = 'status' AND b = 'DRAFT' AND a = 'PUBLISHED', changes_fields, changes_before, changes_after)";
    expect(await sqlIds(sql)).toEqual(['published']);
  });

  it('filters facets and exports, and reads the attribution back', async () => {
    const q = 'change.after:status:PUBLISHED';
    const facet = await facets(ch, projectId, { ...range, field: 'id', q, limit: 10 });
    expect(facet.values.map(({ value }) => value).sort()).toEqual(['published', 'two-rooms']);
    const lines = [];
    for await (const line of exportEvents(ch, projectId, { ...range, q, format: 'jsonl' })) lines.push(JSON.parse(line));
    const exported = lines.find((event) => event.id === 'two-rooms');
    expect(exported.changes).toMatchObject([
      { record: { type: 'room', id: '1', version: '4' }, commit: { state: 'committed', id: 'tx' } },
      { record: { type: 'room', id: '2' } },
    ]);
    expect(exported.changes[1]).not.toHaveProperty('commit');
    expect(lines.find((event) => event.id === 'published').changes[0]).not.toHaveProperty('record');
  });
});
