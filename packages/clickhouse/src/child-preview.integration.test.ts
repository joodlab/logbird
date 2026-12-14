import { randomUUID } from 'node:crypto';
import { consoleEventDetailSchema } from '@logbird/contracts';
import { expect, it } from 'vitest';
import { createClickHouseClient, getConsoleEvent, getEvent, insertEvents, normalizeEvent, purgeProject } from './index';

it.runIf(process.env.CLICKHOUSE_URL)(
  'previews only the first five distinct direct children across operations, without their payloads',
  async () => {
    const ch = createClickHouseClient();
    const projectId = `test-preview-${randomUUID()}`;
    const receivedAt = new Date();
    const event = (id: string, parentEventId: string, offset: number) => {
      const input = {
        id,
        occurredAt: new Date(receivedAt.getTime() - 60_000 + offset).toISOString(),
        action: 'room.updated',
        description: `Updated ${id}`,
        context: { parentEventId, operationId: id === 'c1' ? 'separate' : 'op' },
        metadata: { note: 'x'.repeat(32_768) },
      };
      const normalized = normalizeEvent(input, { projectId, receivedAt });
      if (!normalized.ok) throw new Error(normalized.reason);
      return normalized.row;
    };
    try {
      await insertEvents(ch, [
        event('root', 'root', 0),
        event('grandchild', 'c2', 0),
        ...Array.from({ length: 8 }, (_, i) => event(`c${8 - i}`, 'root', 1)),
        event('c1', 'root', 2),
      ]);
      const result = consoleEventDetailSchema.parse(await getConsoleEvent(ch, projectId, 'root'));
      expect(result.childCount).toBe(9);
      expect(result.childPreview?.map((e) => e.id)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);
      expect(result.childPreview?.[0]).toEqual({
        id: 'c1',
        action: 'room.updated',
        description: 'Updated c1',
        outcome: 'success',
        timestamp: new Date(receivedAt.getTime() - 59_999).toISOString(),
      });
      expect(await getEvent(ch, projectId, 'root')).not.toHaveProperty('childPreview');
      expect(await getConsoleEvent(ch, projectId, 'c1')).toMatchObject({ childCount: 0, childPreview: [] });
      expect(await getConsoleEvent(ch, projectId, 'absent')).toBeNull();
    } finally {
      await purgeProject(ch, projectId);
      await ch.close();
    }
  },
  120_000,
);
