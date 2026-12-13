// Database schema is a prerequisite. Tests never migrate implicitly: opt in with
// CLICKHOUSE_TEST_MIGRATE=1, or deploy schema in a separately coordinated command.
import { randomUUID } from 'node:crypto';
import { eventSchema, facetResponseSchema } from '@logbird/contracts';
import { expect, it } from 'vitest';
import { maskEvent } from './field-mask';
import {
  createClickHouseClient,
  exportEvents,
  facets,
  getEvent,
  insertEvents,
  liveEvents,
  migrate,
  normalizeEvent,
  purgeProject,
  searchEvents,
} from './index';

it.runIf(process.env.CLICKHOUSE_URL)(
  'live tail pages a 1,000-event burst with one received_at completely by (received_at, event_id) (#76)',
  async () => {
    const ch = createClickHouseClient();
    const p = `test-live-burst-${randomUUID()}`;
    const receivedAt = new Date();
    const since = new Date(receivedAt.getTime() - 1000).toISOString();
    try {
      if (process.env.CLICKHOUSE_TEST_MIGRATE === '1') await migrate(ch);
      const rows = Array.from({ length: 1000 }, (_, i) =>
        normalizeEvent({ id: `burst_${String(i).padStart(4, '0')}`, action: 'burst.created' }, { projectId: p, receivedAt }),
      );
      await insertEvents(
        ch,
        rows.flatMap((r) => (r.ok ? [r.row] : [])),
      );
      const seen: string[] = [];
      let before: { beforeReceivedAt: string; beforeId: string } | undefined;
      for (let page = 0; page < 10; page++) {
        const data = await liveEvents(ch, p, { since, limit: 200, ...before });
        for (const e of data) eventSchema.parse(e);
        seen.push(...data.map((e) => e.id));
        const last = data.at(-1);
        if (data.length < 200 || !last) break;
        // The cursor is the last row's (receivedAt, id): every row in the answer shares one received_at.
        expect(new Set(data.map((e) => e.receivedAt)).size).toBe(1);
        before = { beforeReceivedAt: last.receivedAt, beforeId: last.id };
      }
      expect(seen).toHaveLength(1000);
      expect(new Set(seen).size).toBe(1000);
      // Newest arrival first, ties by id descending, as the endpoint documents.
      expect(seen[0]).toBe('burst_0999');
      expect(seen.at(-1)).toBe('burst_0000');
      // Without a cursor the answer is unchanged: the newest 200.
      const plain = await liveEvents(ch, p, { since, limit: 200 });
      expect(plain.map((e) => e.id)).toEqual(seen.slice(0, 200));
    } finally {
      await purgeProject(ch, p);
      await ch.close();
    }
  },
  120_000,
);

it.runIf(process.env.CLICKHOUSE_URL)(
  'a support agent sent with a name and no id reads as that agent everywhere, with an empty id (#409)',
  async () => {
    const ch = createClickHouseClient();
    const p = `test-name-only-agent-${randomUUID()}`;
    const now = Date.now();
    const from = new Date(now - 3_600_000).toISOString(),
      to = new Date(now + 1000).toISOString();
    const key = Buffer.alloc(32, 9);
    try {
      if (process.env.CLICKHOUSE_TEST_MIGRATE === '1') await migrate(ch);
      const events = [
        { id: 'named', action: 'refund.issued', actor: { id: 'cust_1' }, impersonator: { name: 'Sam from support (fictional)' } },
        { id: 'address', action: 'refund.issued', actor: { id: 'cust_1' }, impersonator: { name: 'sam@example.test' } },
        { id: 'plain', action: 'refund.issued', actor: { id: 'cust_1' } },
      ];
      await insertEvents(
        ch,
        events.flatMap((e, i) => {
          const r = normalizeEvent({ ...e, occurredAt: new Date(now - 10_000 - i).toISOString() }, { projectId: p, receivedAt: new Date(now) });
          return r.ok ? [r.row] : [];
        }),
      );
      const found = await searchEvents(ch, p, { from, to, q: 'impersonator.name:"Sam from support (fictional)"', limit: 20, order: 'desc' });
      expect(found.data.map((e) => e.impersonator)).toEqual([{ id: '', name: 'Sam from support (fictional)' }]);
      expect((await getEvent(ch, p, 'named'))?.event.impersonator).toEqual({ id: '', name: 'Sam from support (fictional)' });
      expect((await getEvent(ch, p, 'plain'))?.event.impersonator).toBeNull();
      const live = await liveEvents(ch, p, { since: new Date(now - 1000).toISOString(), limit: 20 });
      expect(live.find((e) => e.id === 'named')?.impersonator).toEqual({ id: '', name: 'Sam from support (fictional)' });
      // Masks apply unchanged: an address-carrying name becomes its pseudonym, the empty id stays.
      const address = (await getEvent(ch, p, 'address'))?.event;
      if (!address) throw new Error('the stored event was not found');
      const masked = maskEvent(address, ['actor_email'], key);
      expect(masked.impersonator?.id).toBe('');
      expect(masked.impersonator?.name).toMatch(/^masked:[0-9a-f]{24}$/);
      // Facets: both land in the empty-id bucket (the console labels it "No support agent ID").
      const facet = facetResponseSchema.parse(await facets(ch, p, { from, to, field: 'impersonator', limit: 10 }));
      expect(facet.values.find((v) => v.value === '')).toMatchObject({ count: 3, label: 'No support agent ID' });
      // Export carries the name with an empty id.
      const lines: { id: string; impersonator: unknown }[] = [];
      for await (const line of exportEvents(ch, p, { from, to, format: 'jsonl' })) lines.push(JSON.parse(line));
      expect(lines.find((e) => e.id === 'named')?.impersonator).toEqual({ id: '', name: 'Sam from support (fictional)' });
    } finally {
      await purgeProject(ch, p);
      await ch.close();
    }
  },
  120_000,
);
