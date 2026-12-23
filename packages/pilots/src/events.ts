import type { PilotEvent, PilotRun, PilotScenario, PilotSourceAction } from './types';

/** Planted in every withheld field, so a leak anywhere is searchable. It is not a credential. */
export const PILOT_CANARY = 'CANARY-PILOT-WITHHELD';
/** A fixed run, so a page can show the same history every time. */
export const DEMO_RUN: PilotRun = { runId: 'demo', baseTime: '2026-11-16T09:00:00.000Z' };

// Reserved for documentation (RFC 5737).
const STAFF_IP = '203.0.113.24';
const STAFF_USER_AGENT = 'PilotBrowser/1.0';

function executorOf(executor: string, cause: number): PilotEvent['executor'] {
  const [id = executor, attempt] = executor.split('#');
  let type = 'worker';
  if (id === 'api' || id === 'webhook') type = id;
  else if (id === 'support-agent') type = 'agent';
  return { type, id, ...(attempt !== undefined && { jobId: `${id}-${cause}`, attempt: Number(attempt) }) };
}

/** The host's own actions, withheld content included. Only `captureEvent` may turn one into an event. */
export function pilotSourceActions(scenario: PilotScenario, run: PilotRun = DEMO_RUN): PilotSourceAction[] {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(run.runId)) throw new TypeError('runId must be 1 to 40 lowercase letters, digits or dashes.');
  const start = Date.parse(run.baseTime);
  if (!Number.isFinite(start)) throw new TypeError('baseTime must be an ISO 8601 time.');
  const at = (event: number) => new Date(start + (event - 1) * 60_000).toISOString();
  const prefix = `${scenario.id}-${run.runId}`;
  return scenario.steps(at).map((step, index) => {
    const number = index + 1;
    const person = scenario.people[step.actor];
    if (!person) throw new TypeError(`${scenario.id} event ${number} names an unknown actor.`);
    const byStaff = person.type === 'user' && step.executor === 'api';
    return {
      id: `${prefix}-${number}`,
      occurredAt: at(number),
      environment: 'pilot',
      source: `pilot-${scenario.id}`,
      action: step.action,
      outcome: step.outcome ?? 'success',
      description: step.description,
      actor: { type: person.type, id: step.actor, ...(person.name && { name: person.name }), ...(person.email && { email: person.email }) },
      ...(step.impersonator && { impersonator: { id: step.impersonator, name: scenario.people[step.impersonator]?.name } }),
      executor: executorOf(step.executor, step.parent ?? number),
      ...(step.tenant && { tenant: { id: step.tenant, name: scenario.tenants[step.tenant] ?? step.tenant } }),
      targets: step.targets.map((record) => {
        const split = record.indexOf(':');
        const name = scenario.recordNames?.[record];
        return { type: record.slice(0, split), id: record.slice(split + 1), ...(name && { name }) };
      }),
      ...(step.changes && { changes: step.changes }),
      context: {
        operationId: `${prefix}-op-${step.operation.toLowerCase()}`,
        ...(step.parent && { parentEventId: `${prefix}-${step.parent}` }),
        ...(byStaff && { ip: STAFF_IP, userAgent: STAFF_USER_AGENT }),
      },
      metadata: { evidence: step.evidence ?? {} },
      schemaVersion: '1',
      withheld: Object.fromEntries((step.withheld ?? []).map((field) => [field, `${PILOT_CANARY} ${field}`])),
    };
  });
}

/** Copies the permitted fields one by one. A field nobody lists here is never sent. */
export function captureEvent(action: PilotSourceAction): PilotEvent {
  return {
    id: action.id,
    occurredAt: action.occurredAt,
    environment: action.environment,
    source: action.source,
    action: action.action,
    outcome: action.outcome,
    description: action.description,
    actor: action.actor,
    ...(action.impersonator && { impersonator: action.impersonator }),
    executor: action.executor,
    ...(action.tenant && { tenant: action.tenant }),
    targets: action.targets,
    ...(action.changes && { changes: action.changes }),
    context: action.context,
    metadata: { evidence: action.metadata.evidence },
    schemaVersion: action.schemaVersion,
  };
}

/** The exact events a pilot sends. The same run always gives the same events. */
export const pilotEvents = (scenario: PilotScenario, run: PilotRun = DEMO_RUN): PilotEvent[] => pilotSourceActions(scenario, run).map(captureEvent);
