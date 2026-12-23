import type { AuditEvent } from '@logbird/sdk/read';
import { AGENT_ACTIONS, AGENT_SCHEMA } from './vocabulary';

export interface PartySummary {
  type: string;
  id: string;
  name: string;
}
export interface RecordSummary {
  type: string;
  id: string;
}
/**
 * What the events say about the approval behind a tool call.
 * - `approved`: one approval, decided before the call, for this tool and these records.
 * - `not_covered`: approved, but for another tool or other records.
 * - `decided_after`: approved only after the call started.
 * - `conflicting`: the events hold different decisions for one approval.
 * - `not_found`: the call names an approval whose decision is not among the events.
 * - `not_referenced`: the call names no approval.
 * - `unclear`: approved, but the events do not list enough to tell what it covered or when.
 */
export type ApprovalStatus =
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'cancelled'
  | 'conflicting'
  | 'not_covered'
  | 'decided_after'
  | 'not_found'
  | 'not_referenced'
  | 'unclear';
export interface AttemptSummary {
  attempt: number | null;
  /** `no_result`: the start was recorded and no end was. */
  outcome: 'success' | 'failure' | 'unknown' | 'no_result';
  durationMs: number | null;
  error: { name?: string; code?: string } | null;
  eventIds: string[];
}
export interface ToolCallSummary {
  callId: string;
  tool: string | null;
  version: string | null;
  effect: 'read' | 'write' | null;
  records: RecordSummary[];
  attempts: AttemptSummary[];
  retries: number;
  approval: { id: string | null; status: ApprovalStatus; eventIds: string[] };
  denial: { by: string | null; policy: string | null; reasonCode: string | null } | null;
}
export interface ApprovalSummary {
  id: string;
  tool: string | null;
  policy: string | null;
  records: RecordSummary[];
  decisions: { decision: string; by: PartySummary | null; reasonCode: string | null; at: string; eventId: string }[];
  eventIds: string[];
}
export interface OutputSummary {
  record: RecordSummary | null;
  state: 'proposed' | 'committed' | 'not_committed' | 'rolled_back' | 'unknown';
  confirmedBy: string | null;
  confirmedAt: string | null;
  callId: string | null;
  changedFields: string[];
  eventId: string;
}
export interface CostSummary {
  amount: string;
  currency: string;
  /** Where the amount came from: the billing source, or the calculation. */
  origin: string;
}
export interface Uncertainty {
  code: string;
  message: string;
  eventIds: string[];
}
export interface AgentRunSummary {
  runId: string;
  agent: { id: string; name: string; version: string };
  model: { provider?: string; id?: string; version?: string } | null;
  requestedBy: PartySummary | null;
  request: { type: string | null; records: RecordSummary[]; summary: string | null; consentPolicy: string | null } | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** The outcome the producer gave the run. Null when no end was recorded. */
  outcome: string | null;
  usage: { input?: string; output?: string; cachedInput?: string } | null;
  /** Kept apart and never added together. */
  cost: { measured: CostSummary | null; estimated: CostSummary | null };
  approvals: ApprovalSummary[];
  toolCalls: ToolCallSummary[];
  outputs: OutputSummary[];
  uncertainty: Uncertainty[];
  /** Every event this summary was built from. */
  eventIds: string[];
}

const attribute = (event: AuditEvent, key: string): string | undefined =>
  Object.hasOwn(event.attributes, `metadata.${key}`) ? event.attributes[`metadata.${key}`] : undefined;
const agentField = (event: AuditEvent, key: string) => attribute(event, `agent.${key}`);
const integer = (value: string | undefined): number | null => (value !== undefined && /^\d{1,15}$/.test(value) ? Number(value) : null);
const party = (event: AuditEvent): PartySummary | null => event.actor && { type: event.actor.type, id: event.actor.id, name: event.actor.name };
const records = (event: AuditEvent): RecordSummary[] => event.targets.map(({ type, id }) => ({ type, id }));
const recordKey = (record: RecordSummary) => JSON.stringify([record.type, record.id]);
/** Whether the event lists every record its producer counted. Logbird indexes at most 64. */
const listsAll = (event: AuditEvent, count: string) => integer(agentField(event, count) ?? '0') === event.targets.length;
const inOrder = (a: AuditEvent, b: AuditEvent) => (a.timestamp === b.timestamp ? (a.id < b.id ? -1 : 1) : a.timestamp < b.timestamp ? -1 : 1);
function groupBy(events: readonly AuditEvent[], key: string): Map<string, AuditEvent[]> {
  const groups = new Map<string, AuditEvent[]>();
  for (const event of events) {
    const value = agentField(event, key);
    if (value === undefined) continue;
    const group = groups.get(value);
    if (group) group.push(event);
    else groups.set(value, [event]);
  }
  return groups;
}
const ids = (events: readonly AuditEvent[]) => events.map((event) => event.id);

/**
 * Reads agent runs back from events recorded with `agentAudit`. It uses only the events given: a decision or a commit
 * that is missing from them is reported as not found, never assumed. Everything here is what the producer reported.
 */
export function summarizeRuns(events: readonly AuditEvent[]): AgentRunSummary[] {
  const known = events.filter((event) => agentField(event, 'schema') === AGENT_SCHEMA).sort(inOrder);
  return [...groupBy(known, 'runId')].map(([runId, runEvents]) => summarizeRun(runId, runEvents));
}

function summarizeRun(runId: string, events: readonly AuditEvent[]): AgentRunSummary {
  const of = (action: string) => events.filter((event) => event.action === action);
  const started = of(AGENT_ACTIONS.runStarted)[0];
  const ends = of(AGENT_ACTIONS.runFinished);
  const finished = ends.length === 1 ? ends[0] : undefined;
  const uncertainty: Uncertainty[] = [];
  const doubt = (code: string, message: string, about: readonly AuditEvent[] = []) => {
    uncertainty.push({ code, message, eventIds: ids(about) });
  };

  const approvalEvents = groupBy([...of(AGENT_ACTIONS.approvalRequested), ...of(AGENT_ACTIONS.approvalDecided)], 'approval.id');
  const approvals = [...approvalEvents].map(([id, group]) => summarizeApproval(id, group));

  const toolEvents = events.filter((event) =>
    ([AGENT_ACTIONS.toolStarted, AGENT_ACTIONS.toolAttempted, AGENT_ACTIONS.toolDenied] as string[]).includes(event.action),
  );
  const toolCalls = [...groupBy(toolEvents, 'tool.callId')].map(([callId, group]) => summarizeCall(callId, group, approvalEvents));

  const outputEvents = of(AGENT_ACTIONS.outputRecorded);
  const outputs = outputEvents.map(summarizeOutput);

  if (!started) doubt('run_start_missing', 'The start of this run is not among the events, so who requested it is not known.');
  if (ends.length === 0)
    doubt('run_unfinished', 'No end of this run was recorded. It may still be running, or it may have stopped without reporting.');
  if (ends.length > 1) doubt('run_end_conflicting', 'More than one end of this run was recorded.', ends);

  for (const call of toolCalls) {
    const about = toolEvents.filter((event) => agentField(event, 'tool.callId') === call.callId);
    if (call.attempts.some((attempt) => attempt.outcome === 'no_result'))
      doubt('tool_result_missing', `An attempt of ${call.tool ?? 'a tool'} started and no result was recorded. What it did is not known.`, about);
    const ran = call.attempts.length > 0;
    if (call.effect === null && ran) doubt('tool_effect_unknown', `Whether ${call.tool ?? 'this tool'} can change anything was not recorded.`, about);
    if (ran && call.effect === 'write' && call.approval.status !== 'approved')
      doubt(`approval_${call.approval.status}`, APPROVAL_DOUBTS[call.approval.status], [
        ...about,
        ...(approvalEvents.get(call.approval.id ?? '') ?? []),
      ]);
    if (ran && call.effect === 'write' && !outputs.some((output) => output.callId === call.callId && output.state === 'committed'))
      doubt(
        'commit_unconfirmed',
        `No system of record confirmed a change by ${call.tool ?? 'this tool'}. A successful attempt does not show one.`,
        about,
      );
  }
  for (const approval of approvals) {
    const self = approval.decisions.filter((decision) => decision.by?.type === 'agent' || decision.by?.id === started?.executor?.id);
    if (self.length)
      doubt(
        'approver_is_agent',
        'The approval was decided by an agent, not a person.',
        events.filter((event) => self.some((decision) => decision.eventId === event.id)),
      );
    if (!approval.decisions.length)
      doubt('approval_undecided', 'Approval was requested and no decision is among the events.', approvalEvents.get(approval.id));
  }

  const cost = { measured: readCost(finished, 'measured', 'source'), estimated: readCost(finished, 'estimated', 'method') };
  if (!cost.measured)
    doubt(
      'cost_not_measured',
      cost.estimated ? 'The cost is an estimate. No billed amount was recorded.' : 'No cost was recorded.',
      finished ? [finished] : [],
    );
  const cut = events.filter((event) => agentField(event, 'omitted') !== undefined);
  if (cut.length) doubt('fields_omitted', 'The producer left out values that did not fit their field. `metadata.agent.omitted` names them.', cut);

  const identity = started ?? events[0];
  const model = identity && {
    provider: agentField(identity, 'model.provider'),
    id: agentField(identity, 'model.id'),
    version: agentField(identity, 'model.version'),
  };
  return {
    runId,
    agent: { id: executorOf(events)?.id ?? '', name: executorOf(events)?.name ?? '', version: (identity && agentField(identity, 'version')) ?? '' },
    model: model && (model.provider || model.id) ? model : null,
    requestedBy: started ? party(started) : null,
    request: started
      ? {
          type: agentField(started, 'request.type') ?? null,
          records: records(started),
          summary: agentField(started, 'request.summary') ?? null,
          consentPolicy: agentField(started, 'request.consentPolicy') ?? null,
        }
      : null,
    startedAt: started?.timestamp ?? null,
    finishedAt: finished?.timestamp ?? null,
    outcome: finished?.outcome ?? null,
    usage:
      finished && ['input', 'output', 'cachedInput'].some((name) => agentField(finished, `usage.${name}`) !== undefined)
        ? {
            input: agentField(finished, 'usage.input'),
            output: agentField(finished, 'usage.output'),
            cachedInput: agentField(finished, 'usage.cachedInput'),
          }
        : null,
    cost,
    approvals,
    toolCalls,
    outputs,
    uncertainty,
    eventIds: ids(events),
  };
}

const APPROVAL_DOUBTS: Record<Exclude<ApprovalStatus, 'approved'>, string> = {
  rejected: 'The tool ran although its approval was rejected.',
  expired: 'The tool ran although its approval had expired.',
  cancelled: 'The tool ran although its approval was cancelled.',
  conflicting: 'The events hold different decisions for the approval of this call.',
  not_covered: 'The approval this call names was given for another tool or other records.',
  decided_after: 'The approval was decided after this call started.',
  not_found: 'The call names an approval whose decision is not among the events.',
  not_referenced: 'The call names no approval. Your application may allow it without one.',
  unclear: 'The events do not show what the approval covered, or whether it came first.',
};

const executorOf = (events: readonly AuditEvent[]) => events.find((event) => event.executor?.type === 'agent')?.executor;

function summarizeApproval(id: string, events: readonly AuditEvent[]): ApprovalSummary {
  const first = events[0];
  return {
    id,
    tool: events.map((event) => agentField(event, 'approval.tool')).find((tool) => tool !== undefined) ?? null,
    policy: events.map((event) => agentField(event, 'approval.policy.id')).find((policy) => policy !== undefined) ?? null,
    records: first ? records(first) : [],
    decisions: events
      .filter((event) => event.action === AGENT_ACTIONS.approvalDecided)
      .map((event) => ({
        decision: agentField(event, 'approval.decision') ?? 'unknown',
        by: party(event),
        reasonCode: agentField(event, 'approval.reasonCode') ?? null,
        at: event.timestamp,
        eventId: event.id,
      })),
    eventIds: ids(events),
  };
}

function summarizeCall(callId: string, events: readonly AuditEvent[], approvals: ReadonlyMap<string, readonly AuditEvent[]>): ToolCallSummary {
  const denial = events.find((event) => event.action === AGENT_ACTIONS.toolDenied);
  const runs = events.filter((event) => event !== denial);
  // One attempt is its start (writes only) and its end, matched by number.
  const attempts = [...groupBy(runs, 'tool.attempt')].map(([number, group]): AttemptSummary => {
    const end = group.find((event) => event.action === AGENT_ACTIONS.toolAttempted);
    const error = end && { name: attribute(end, 'error.name'), code: attribute(end, 'error.code') };
    return {
      attempt: integer(number),
      outcome: end ? (end.outcome === 'success' || end.outcome === 'failure' ? end.outcome : 'unknown') : 'no_result',
      durationMs: end ? integer(agentField(end, 'durationMs')) : null,
      error: error && (error.name || error.code) ? error : null,
      eventIds: ids(group),
    };
  });
  const first = events[0] as AuditEvent;
  const effect = agentField(first, 'tool.effect');
  return {
    callId,
    tool: agentField(first, 'tool.name') ?? null,
    version: agentField(first, 'tool.version') ?? null,
    effect: effect === 'read' || effect === 'write' ? effect : null,
    records: records(first),
    attempts,
    retries: Math.max(0, attempts.length - 1),
    approval: judgeApproval(runs.length ? runs : events, approvals),
    denial: denial
      ? {
          by: agentField(denial, 'denial.by.id') ?? null,
          policy: agentField(denial, 'denial.policy.id') ?? null,
          reasonCode: agentField(denial, 'denial.reasonCode') ?? null,
        }
      : null,
  };
}

/** Whether a decision among the events covers this call. Anything not shown by an event is not an approval. */
function judgeApproval(call: readonly AuditEvent[], approvals: ReadonlyMap<string, readonly AuditEvent[]>): ToolCallSummary['approval'] {
  const named = new Set(call.map((event) => agentField(event, 'approval.id')));
  const [id] = named;
  if (id === undefined && named.size === 1) return { id: null, status: 'not_referenced', eventIds: [] };
  if (named.size > 1 || id === undefined) return { id: id ?? null, status: 'conflicting', eventIds: ids(call) };
  const decided = (approvals.get(id) ?? []).filter((event) => event.action === AGENT_ACTIONS.approvalDecided);
  const result = (status: ApprovalStatus) => ({ id, status, eventIds: ids(decided) });
  const words = new Set(decided.map((event) => agentField(event, 'approval.decision')));
  if (words.size > 1) return result('conflicting');
  const [word] = words;
  if (word === undefined) return result('not_found');
  if (word !== 'approved') return result(word === 'rejected' || word === 'expired' || word === 'cancelled' ? word : 'unclear');

  const decision = decided[0] as AuditEvent;
  const tool = agentField(decision, 'approval.tool');
  const covered = new Set(records(decision).map(recordKey));
  let unclear = tool === undefined || covered.size === 0 || !listsAll(decision, 'approval.records');
  for (const event of call) {
    if (tool !== undefined && agentField(event, 'tool.name') !== tool) return result('not_covered');
    if (covered.size && listsAll(decision, 'approval.records') && records(event).some((record) => !covered.has(recordKey(record))))
      return result('not_covered');
    if (!event.targets.length || !listsAll(event, 'tool.records')) unclear = true;
    // An end is dated when the attempt ended, so go back by its duration.
    const duration = event.action === AGENT_ACTIONS.toolAttempted ? integer(agentField(event, 'durationMs')) : 0;
    const start = Date.parse(event.timestamp) - (duration ?? 0);
    // Durations are rounded, so allow a millisecond.
    if (start + 1 < Date.parse(decision.timestamp)) return result('decided_after');
    if (duration === null && !call.some((other) => other.action === AGENT_ACTIONS.toolStarted)) unclear = true;
  }
  return result(unclear ? 'unclear' : 'approved');
}

function summarizeOutput(event: AuditEvent): OutputSummary {
  const claimed = agentField(event, 'output.state');
  const confirmedBy = agentField(event, 'output.confirmedBy') ?? null;
  const confirmedAt = attribute(event, 'commit.at') ?? null;
  const states = ['proposed', 'committed', 'not_committed', 'rolled_back'] as const;
  const state = states.find((word) => word === claimed) ?? 'unknown';
  const confirmed = confirmedBy !== null && confirmedAt !== null && attribute(event, 'commit.state') === 'committed';
  return {
    record: records(event)[0] ?? null,
    state: state === 'committed' && !confirmed ? 'unknown' : state,
    confirmedBy,
    confirmedAt,
    callId: agentField(event, 'output.callId') ?? null,
    changedFields: event.changes.map((change) => change.field),
    eventId: event.id,
  };
}

function readCost(event: AuditEvent | undefined, basis: 'measured' | 'estimated', by: 'source' | 'method'): CostSummary | null {
  if (!event) return null;
  const [amount, currency, origin] = ['amount', 'currency', by].map((name) => agentField(event, `cost.${basis}.${name}`));
  return amount !== undefined && currency !== undefined && origin !== undefined ? { amount, currency, origin } : null;
}
