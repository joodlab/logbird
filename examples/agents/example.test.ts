import { Logbird } from '@logbird/sdk';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startFictionalLogbird } from './fictional-logbird';
import { type Investigation, openInvestigator } from './investigator';
import { playScenario } from './scenario';

const PALM = 'hotel-palm';
let logbird: Awaited<ReturnType<typeof startFictionalLogbird>>;
let investigator: Awaited<ReturnType<typeof openInvestigator>>;
let palm: Awaited<ReturnType<typeof playScenario>>;
let sea: Awaited<ReturnType<typeof playScenario>>;

beforeAll(async () => {
  logbird = await startFictionalLogbird(PALM);
  const client = new Logbird({ endpoint: logbird.endpoint, apiKey: logbird.ingestKey });
  palm = await playScenario(client, PALM);
  // Another customer of the same project. Nothing of it may reach the investigator.
  sea = await playScenario(client, 'hotel-sea');
  // Its event even names the first hotel's operation.
  client.track({ id: 'sea-in-palm', action: 'room_rate.updated', tenant: { id: 'hotel-sea' }, context: { operationId: palm.approved } });
  await client.shutdown();
  investigator = await openInvestigator({ endpoint: logbird.endpoint, readKey: logbird.readKey, scope: { tenantId: PALM } });
}, 30_000);
afterAll(async () => {
  await investigator?.close();
  await logbird?.close();
});

it('shows the approved change: the request, the approval, a failed attempt, the retry and the commit', async () => {
  const { runs, events, otherEventIds } = await investigator.ask<Investigation>('investigate_operation', { operationId: palm.approved });
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({
    agent: { id: 'rate-assistant', version: '3.2.0' },
    requestedBy: { id: 'user-maya' },
    outcome: 'success',
    cost: { measured: { amount: '0.0412' }, estimated: { amount: '0.0398' } },
    outputs: [{ record: { id: 'rate-sea-view' }, state: 'committed', confirmedBy: 'hotel-rates-db' }],
    uncertainty: [],
  });
  expect(runs[0]?.toolCalls.find((call) => call.effect === 'write')).toMatchObject({
    retries: 1,
    approval: { status: 'approved' },
    attempts: [{ outcome: 'failure', error: { name: 'RateStoreTimeout', code: 'ETIMEDOUT' } }, { outcome: 'success' }],
  });
  // The hotel's own business event is cited beside the run.
  expect(events.filter((event) => otherEventIds.includes(event.eventId)).map((event) => event.action)).toEqual(['room_rate.updated']);
  expect(palm.hotel.rates.get('rate-sea-view')).toEqual({ price: 195, version: 5 });
});

it('shows the denied change: rejected, never run, nothing changed', async () => {
  const { runs, otherEventIds } = await investigator.ask<Investigation>('investigate_operation', { operationId: palm.denied });
  expect(runs[0]).toMatchObject({
    outcome: 'denied',
    approvals: [{ decisions: [{ decision: 'rejected', by: { id: 'user-omar' }, reasonCode: 'below_floor_price' }] }],
    toolCalls: [{ attempts: [], denial: { reasonCode: 'approval_rejected' } }],
    outputs: [],
  });
  expect(runs[0]?.uncertainty.map(({ code }) => code)).toEqual(['cost_not_measured']);
  expect(otherEventIds).toEqual([]);
  expect(palm.hotel.rates.get('rate-suite')).toEqual({ price: 420, version: 9 });
});

it('cites only events that exist in the scope', async () => {
  const { runs, events } = await investigator.ask<Investigation>('investigate_operation', { operationId: palm.approved });
  const cited = new Set(events.map((event) => event.eventId));
  for (const run of runs) for (const id of [...run.eventIds, ...run.uncertainty.flatMap((item) => item.eventIds)]) expect(cited).toContain(id);
  expect(cited).not.toContain('sea-in-palm');
  await expect(investigator.ask('get_event', { id: [...cited][0] })).resolves.toMatchObject({ event: { eventId: [...cited][0] } });
});

it('reads nothing of the other hotel, and reads only with a viewer token', async () => {
  const other = await investigator.ask<Investigation>('investigate_operation', { operationId: sea.approved });
  expect([other.runs, other.events]).toEqual([[], []]);
  expect(await investigator.ask('get_event', { id: 'sea-in-palm' })).toMatchObject({ event: null });
  const all = await investigator.ask<Investigation>('search_events', { limit: 50 });
  expect(JSON.stringify(all)).not.toContain('sea-in-palm');
  const reads = logbird.requests.filter((request) => request.bearer !== 'ingest key');
  expect(
    new Set(reads.map(({ method, path, bearer }) => (method === 'GET' ? `GET with a ${bearer}` : `${method} ${path} with the ${bearer}`))),
  ).toEqual(new Set(['POST /v1/viewer-tokens with the read key', 'GET with a viewer token']));
});

it('reads nothing when the key does not grant the configured scope', async () => {
  const wider = await openInvestigator({ endpoint: logbird.endpoint, readKey: logbird.readKey, scope: { tenantId: 'hotel-sea' } });
  try {
    await expect(wider.ask('search_events')).rejects.toThrow('scope_refused');
  } finally {
    await wider.close();
  }
}, 20_000);
