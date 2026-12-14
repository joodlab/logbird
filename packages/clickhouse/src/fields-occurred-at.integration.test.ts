import { randomUUID } from 'node:crypto';
import { fieldsResponseSchema, parseJsonExact } from '@logbird/contracts';
import { expect, it } from 'vitest';
import { createClickHouseClient, insertEvents, listFields, normalizeEvent, purgeProject } from './index';

it.runIf(process.env.CLICKHOUSE_URL)(
  'real ClickHouse: Fields measures occurredAt from the payload, and every core share from one population',
  async () => {
    const ch = createClickHouseClient();
    const p = `test-fields-occurred-at-${randomUUID()}`;
    const now = new Date();
    const at = (msAgo: number) => new Date(now.getTime() - msAgo).toISOString();
    const range = { from: at(3_600_000), to: new Date(now.getTime() + 1000).toISOString() };
    try {
      const inputs = [
        // Sent their own time: an ISO string and epoch milliseconds.
        { id: 'iso', action: 'booking.updated', occurredAt: at(40_000), actor: { id: 'u_1' }, context: { operationId: 'op_1' } },
        { id: 'epoch', action: 'booking.moved', occurredAt: now.getTime() - 30_000, actor: { id: 'u_2' }, context: { requestId: 'req_1' } },
        // Not provided: missing, null and empty use receive time without a warning.
        { id: 'missing', action: 'session.started', actor: { id: 'u_1' }, context: { operationId: 'op_2', requestId: 'req_2' } },
        { id: 'null', action: 'session.ended', occurredAt: null },
        { id: 'empty', action: 'session.idle', occurredAt: '' },
        // Unusable: stored at receive time with a warning. Counts as not provided.
        { id: 'unparseable', action: 'room.viewed', occurredAt: 'last tuesday' },
        { id: 'seconds', action: 'room.left', occurredAt: Math.floor(now.getTime() / 1000) },
        // A nested key of the same name is not the envelope field.
        { id: 'nested', action: 'room.booked', metadata: { occurredAt: at(5000) } },
      ];
      const rows = inputs.map((e) => normalizeEvent(e, { projectId: p, receivedAt: now }));
      expect(rows.every((r) => r.ok)).toBe(true);
      await insertEvents(
        ch,
        rows.flatMap((r) => (r.ok ? [r.row] : [])),
      );

      const fields = fieldsResponseSchema.parse(await listFields(ch, p, range));
      expect(fields).toMatchObject({ eventCount: 8, operationOrRequestCoverage: 3 / 8 });
      const field = (key: string) => fields.data.find((f) => f.key === key);
      expect(field('occurredAt')).toMatchObject({ kind: 'core', coverage: 2 / 8, distinctApprox: 2 });
      expect(field('occurredAt')?.samples).toHaveLength(2);
      expect(Date.parse(field('occurredAt')?.lastSeen ?? '')).toBe(now.getTime() - 30_000);
      // The stored time always has a value.
      expect(field('timestamp')?.coverage).toBe(1);

      // Shares of one scan, over one total; an alias reports what its key reports.
      expect(field('operation')?.coverage).toBe(2 / 8);
      expect(field('request')?.coverage).toBe(2 / 8);
      expect(field('actor')).toMatchObject({ coverage: 3 / 8, distinctApprox: 2 });
      expect({ ...field('actor.id'), key: 'actor' }).toEqual(field('actor'));
      expect(field('attr.metadata.occurredAt')?.coverage).toBe(1 / 8);
      expect(field('attr.logbird.occurredAt.rejected')?.coverage).toBe(2 / 8);
      expect(new Set(fields.data.map((f) => f.key)).size).toBe(fields.data.length);

      // A range holding only events that sent no time: measured as zero, with no last time.
      const none = fieldsResponseSchema.parse(await listFields(ch, p, { from: at(500), to: range.to }));
      expect(none.data.find((f) => f.key === 'occurredAt')).toMatchObject({ coverage: 0, distinctApprox: 0, samples: [], lastSeen: null });
      // An empty range still answers, with zero shares.
      const empty = fieldsResponseSchema.parse(await listFields(ch, p, { from: at(3_000_000), to: at(2_000_000) }));
      expect(empty.avgConformance).toBe(0);
      expect(empty).toMatchObject({ eventCount: 0, operationOrRequestCoverage: 0 });
      expect(empty.data.find((f) => f.key === 'actor')).toMatchObject({ coverage: 0, distinctApprox: 0, samples: [], lastSeen: null });

      // A rejected number too large to index leaves no rejection attribute.
      const huge = normalizeEvent(
        { id: 'huge', action: 'room.left', occurredAt: parseJsonExact('1'.repeat(256)) },
        { projectId: p, receivedAt: now },
      );
      if (!huge.ok) throw new Error(huge.reason);
      expect(huge.row.attributes['logbird.occurredAt.rejected']).toBeUndefined();
      await insertEvents(ch, [huge.row]);
      const updated = await listFields(ch, p, range);
      expect(updated.data.find((f) => f.key === 'occurredAt')).toMatchObject({ coverage: 2 / 9, distinctApprox: 2 });
    } finally {
      await purgeProject(ch, p);
      await ch.close();
    }
  },
  120_000,
);
