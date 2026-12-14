import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createClickHouseClient, insertEvents, normalizeEvent, purgeProject, QueryError, searchEvents } from './index';

const cursorAt = (ts: string, id: string) => Buffer.from(JSON.stringify([ts, id])).toString('base64url');

// #408: a date term or cursor position outside what DateTime64 holds (1900-01-01 to 2299-12-31, UTC) is refused before it
// reaches ClickHouse, which would read it as another instant (year 0000 as 1970). Both limits themselves still select
// exactly what they state. Fictional events in their own project, deleted afterwards.
it.runIf(process.env.CLICKHOUSE_URL)(
  'real ClickHouse: out-of-range date terms and cursor positions are refused, the store limits themselves are read exactly',
  async () => {
    const ch = createClickHouseClient();
    const p = `test-store-limits-${randomUUID()}`;
    const receivedAt = new Date();
    const occurred = new Date(receivedAt.getTime() - 60_000).toISOString();
    const widest = { from: '1900-01-01T00:00:00.000Z', to: '2299-12-31T23:59:59.999Z' };
    try {
      const rows = ['limits-a', 'limits-b'].map((id) =>
        normalizeEvent({ id, action: 'qa.limits', occurredAt: occurred, renewedAt: '1970-01-01T00:00:00Z' }, { projectId: p, receivedAt }),
      );
      await insertEvents(
        ch,
        rows.flatMap((r) => (r.ok ? [r.row] : [])),
      );
      const ids = async (q: Parameters<typeof searchEvents>[2]) => (await searchEvents(ch, p, q)).data.map((e) => e.id);
      const all = { ...widest, limit: 10, order: 'asc' as const };

      // The premise: ClickHouse does not refuse year 0000, it reads another instant inside its range.
      const premise = await ch.query({
        query: "SELECT toString(parseDateTime64BestEffortOrNull({t:String},3,'UTC')) v",
        query_params: { t: '0000-01-01T00:00:00.000Z' },
        format: 'JSONEachRow',
      });
      const [read] = (await premise.json()) as { v: string | null }[];
      expect(String(read?.v)).not.toMatch(/^0000-/);

      // Refused with `invalid_query` (QueryError, reason `type`) instead of selecting by a misread instant.
      for (const q of ['occurredAt:>=0000-01-01', 'occurredAt:<2300-01-01', 'receivedAt:>1899-12-31T23:59:59.999Z', 'attr.renewedAt:>0000-01-01'])
        await expect(ids({ ...all, q }), q).rejects.toThrow(QueryError);
      // `occurredAt:>=0000-01-01` read as 1970 would have matched both events: so does the in-range spelling of that intent.
      expect(await ids({ ...all, q: 'occurredAt:>=1900-01-01' })).toEqual(['limits-a', 'limits-b']);
      expect(await ids({ ...all, q: 'occurredAt:<=2299-12-31T23:59:59.999Z' })).toEqual(['limits-a', 'limits-b']);
      expect(await ids({ ...all, q: 'occurredAt:<1900-01-01T00:00:00.001Z' })).toEqual([]);
      expect(await ids({ ...all, q: 'attr.renewedAt:>=1900-01-01' })).toEqual(['limits-a', 'limits-b']);
      expect(await ids({ ...all, q: 'attr.renewedAt:>1970-01-01' })).toEqual([]);

      // Cursor positions: outside the limits refused; on the limits read as the instants they name.
      for (const ts of ['0000-01-01T00:00:00.000Z', '1899-12-31T23:59:59.999Z', '2300-01-01T00:00:00.000Z'])
        await expect(ids({ ...all, cursor: cursorAt(ts, 'x') }), ts).rejects.toThrow('Invalid cursor');
      expect(await ids({ ...all, cursor: cursorAt(widest.from, '0') })).toEqual(['limits-a', 'limits-b']);
      expect(await ids({ ...all, order: 'desc', cursor: cursorAt(widest.to, '~') })).toEqual(['limits-b', 'limits-a']);
      // A position past every event pages to nothing: the limit was not moved onto 1970 or wrapped.
      expect(await ids({ ...all, cursor: cursorAt(widest.to, '~') })).toEqual([]);
      expect(await ids({ ...all, order: 'desc', cursor: cursorAt(widest.from, '0') })).toEqual([]);
    } finally {
      await purgeProject(ch, p);
      await ch.close();
    }
  },
  180_000,
);
