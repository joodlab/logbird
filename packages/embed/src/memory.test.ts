import { describe, expect, it } from 'vitest';
import { auditEvent } from './fixture';
import { createHistory } from './history';
import { createMemoryClient } from './memory';

const at = (minute: number) => `2026-11-10T10:${String(minute).padStart(2, '0')}:00.000Z`;
const events = [
  auditEvent('cancel', { timestamp: at(0), action: 'booking.cancelled', context: { operationId: 'op_1' } }),
  auditEvent('refund-1', {
    timestamp: at(1),
    action: 'payment.refund',
    outcome: 'failure',
    context: { operationId: 'op_1', parentEventId: 'cancel' },
  }),
  auditEvent('refund-2', { timestamp: at(2), action: 'payment.refund', context: { operationId: 'op_1', parentEventId: 'refund-1' } }),
  auditEvent('rate', {
    timestamp: at(3),
    action: 'rate.override',
    actor: { type: 'user', id: 'usr_2', name: 'Quin Abel', email: '' },
    targets: [{ type: 'rate_plan', id: 'rp:3', name: 'Flexible' }],
  }),
  auditEvent('other', { timestamp: at(4), tenant: { id: 'biz_2', name: 'Reef House' } }),
];
const client = createMemoryClient(events, { scope: { tenantId: 'biz_1' } });

async function read(source: Parameters<typeof createHistory>[1], pageSize?: number) {
  const history = createHistory(client, source, { pageSize });
  await history.refresh();
  return history;
}
const ids = (history: Awaited<ReturnType<typeof read>>) => history.getState().events.map((event) => event.id);

describe('memory client', () => {
  it('answers the queries of every view, inside its scope', async () => {
    expect(ids(await read({ kind: 'activity', period: 'all' }))).toEqual(['rate', 'refund-2', 'refund-1', 'cancel']);
    expect(ids(await read({ kind: 'record', record: { type: 'rate_plan', id: 'rp:3' } }))).toEqual(['rate']);
    expect(ids(await read({ kind: 'actor', actorId: 'usr_2' }))).toEqual(['rate']);
    expect(ids(await read({ kind: 'operation', operationId: 'op_1' }))).toEqual(['cancel', 'refund-1', 'refund-2']);
    expect(ids(await read({ kind: 'activity', period: 'all', outcome: 'failure', actions: ['payment.*', 'rate.override'] }))).toEqual(['refund-1']);
    // The events are older than the period, as on a server.
    expect(ids(await read({ kind: 'activity', period: { days: 1 } }))).toEqual([]);
  });

  it('pages through a list and states how far back it reaches', async () => {
    const history = await read({ kind: 'activity', period: 'all' }, 3);
    expect(history.getState()).toMatchObject({ total: 4, hasMore: true, horizon: { retentionDays: 90, oldestEventAt: at(0) } });
    await history.loadMore();
    expect(ids(history)).toEqual(['rate', 'refund-2', 'refund-1', 'cancel']);
    expect(history.getState().hasMore).toBe(false);
  });

  it('gives an event with its causes, and nothing outside the scope', async () => {
    const detail = await client.event('refund-2');
    expect(detail?.parents.map((cause) => cause.id)).toEqual(['cancel', 'refund-1']);
    expect(detail).toMatchObject({ childCount: 0, operationSize: 3 });
    expect(await client.event('other')).toBeNull();
    const narrow = createMemoryClient(events, { scope: { tenantId: 'biz_1', actionPrefixes: ['payment.'] } });
    expect((await narrow.event('refund-1'))?.parents).toEqual([]);
    expect((await narrow.horizon()).oldestEventAt).toBe(at(1));
  });

  it('refuses a query the kit does not write', async () => {
    const history = await read({ kind: 'activity', period: 'all', q: 'tenant:*' });
    expect(history.getState().error?.code).toBe('query_invalid');
  });
});
