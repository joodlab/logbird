import { type AgentRun, agentAudit } from '@logbird/agents';
import { type Logbird, uuidv7 } from '@logbird/sdk';
import { type Change, Hotel } from './hotel';

const MAYA = { type: 'user', id: 'user-maya', name: 'Maya (front desk)' };
const OMAR = { type: 'user', id: 'user-omar', name: 'Omar (manager)' };
const POLICY = { id: 'rate-change-needs-manager', version: '2' };
const TOOL = 'rates.update';
const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const COMMIT = '4c1f0f6f1f0c4b0f9d3a5a2b7c8d9e0f1a2b3c4d';

/**
 * Two requests to a fictional rate assistant. No model is called: a script takes its place, so the events are the same
 * on every run. One change is approved, fails once and commits. The other is rejected and never runs.
 */
export async function playScenario(client: Logbird, tenantId: string) {
  const hotel = new Hotel();
  const audit = agentAudit({
    client,
    agent: { id: 'rate-assistant', version: '3.2.0', name: 'Rate assistant' },
    model: { provider: 'example-ai', id: 'example-large', version: '2026-10' },
    deployment: { commit: COMMIT, release: 'rates-7.1' },
    // Your error tracker returns this id when it captures the exception.
    errorEventId: () => 'c0ffee00c0ffee00c0ffee00c0ffee00',
  });
  const start = (change: Change) =>
    audit.run({
      requestedBy: MAYA,
      tenant: { id: tenantId },
      request: { type: 'room_rates.update', records: [record(change)] },
      operationId: `rate-change-${uuidv7()}`,
      traceId: TRACE_ID,
    });

  const approved: Change = { rateId: 'rate-sea-view', price: 195 };
  const first = start(approved);
  await first.tool({ name: 'rates.read', effect: 'read', records: [record(approved)] }).attempt(() => hotel.rates.get(approved.rateId));
  await change(hotel, client, first, approved, 'approved', tenantId);
  first.finish({
    outcome: 'success',
    usage: { input: 1840, output: 212 },
    cost: {
      measured: { amount: '0.0412', currency: 'USD', source: 'provider-usage-export' },
      estimated: { amount: '0.0398', currency: 'USD', method: 'price-list-2026-12' },
    },
  });

  const denied: Change = { rateId: 'rate-suite', price: 90 };
  const second = start(denied);
  await change(hotel, client, second, denied, 'rejected', tenantId);
  second.finish({ outcome: 'denied', cost: { estimated: { amount: '0.0121', currency: 'USD', method: 'price-list-2026-12' } } });

  return { hotel, approved: first.carrier().operationId, denied: second.carrier().operationId };
}

const record = (change: Change) => ({ type: 'room_rate', id: change.rateId });

async function change(hotel: Hotel, client: Logbird, run: AgentRun, wanted: Change, decision: 'approved' | 'rejected', tenantId: string) {
  const scope = { tool: TOOL, records: [record(wanted)], policy: POLICY };
  const approvalId = run.requestApproval(scope);
  // Omar decides in the hotel's own console. The hotel stores the decision, then records it.
  hotel.decide(approvalId, wanted, decision);
  run.recordApproval({ ...scope, approvalId, decision, by: OMAR, ...(decision === 'rejected' ? { reasonCode: 'below_floor_price' } : {}) });

  const call = run.tool({ name: TOOL, version: '1', effect: 'write', approvalId, records: [record(wanted)] });
  const refusal = hotel.refusal(wanted, approvalId);
  if (refusal) return call.deny({ policy: POLICY, reasonCode: refusal, by: OMAR });

  const update = () => call.attempt(() => hotel.updateRate(wanted, approvalId));
  const { before, after, committedAt } = await update().catch(update);
  // The hotel's own event for the change, sent after its transaction committed.
  const eventId = uuidv7();
  client.track({
    id: eventId,
    action: 'room_rate.updated',
    actor: MAYA,
    executor: { type: 'agent', id: 'rate-assistant' },
    tenant: { id: tenantId },
    targets: [record(wanted)],
    changes: [{ field: 'price', before: before.price, after: after.price }],
    context: { operationId: run.carrier().operationId, traceId: TRACE_ID },
  });
  run.output({
    record: record(wanted),
    state: 'committed',
    effect: 'update',
    callId: call.callId,
    approvalId,
    changedFields: ['price'],
    version: after.version,
    previousVersion: before.version,
    confirmation: { source: 'hotel-rates-db', at: committedAt, eventId },
  });
}
