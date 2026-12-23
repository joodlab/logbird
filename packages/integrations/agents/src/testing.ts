import { normalizeEvent, toEvent } from '@logbird/clickhouse';
import { type EventInput, Logbird } from '@logbird/sdk';
import type { AuditEvent } from '@logbird/sdk/read';
import { vi } from 'vitest';
import { type AgentAuditOptions, agentAudit } from './index';

/** A real SDK client whose requests are kept instead of sent, read back through the server's own normalizer. */
export function capture(options: Partial<AgentAuditOptions> = {}) {
  const sent: EventInput[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const { events: batch } = JSON.parse(String(init.body)) as { events: EventInput[] };
    sent.push(...batch);
    return Response.json({ accepted: batch.length, ids: batch.map((event) => event.id), rejected: [], warnings: [] }, { status: 202 });
  });
  const client = new Logbird({ endpoint: 'http://logbird.invalid', apiKey: 'lb_ingest_fictional', maxRetries: 0 });
  const audit = agentAudit({
    client,
    agent: { id: 'rate-assistant', version: '3.2.0', name: 'Rate assistant' },
    model: { provider: 'example-ai', id: 'example-large', version: '2026-10' },
    ...options,
  });
  return {
    client,
    audit,
    async inputs(): Promise<EventInput[]> {
      await client.flush();
      return sent;
    },
    async events(): Promise<AuditEvent[]> {
      await client.flush();
      return sent.map((event) => {
        const normalized = normalizeEvent(event, { projectId: 'fictional', receivedAt: new Date() });
        if (!normalized.ok) throw new Error(normalized.reason);
        return toEvent(normalized.row) as AuditEvent;
      });
    },
  };
}

export const GUEST_DESK = { type: 'user', id: 'user-maya', name: 'Maya Fictional' };
export const RATE = { type: 'room_rate', id: 'rate-101' };
export const run = { requestedBy: GUEST_DESK, tenant: { id: 'hotel-palm' }, request: { type: 'room_rates.update', records: [RATE] } };
