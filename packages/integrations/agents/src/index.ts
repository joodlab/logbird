import { type EntityId, type EventInput, type Logbird, type LogbirdError, redact, uuidv7 } from '@logbird/sdk';
import { report, summarizeError } from '@logbird/sdk/integration';
import { AGENT_ACTIONS, AGENT_SCHEMA } from './vocabulary';

export { AGENT_ACTIONS, AGENT_SCHEMA } from './vocabulary';

/** Who asked, decided or refused. An email address is never copied from it. */
export interface Party {
  /** `user`, `service`, `system`… */
  type: string;
  id: EntityId;
  name?: string;
}
export interface RecordRef {
  type: string;
  id: EntityId;
  name?: string;
}
export interface AgentIdentity {
  id: string;
  /** The version of your agent (its prompt, tools and policy), not of the model. */
  version: string;
  name?: string;
}
export interface AgentModel {
  provider: string;
  id: string;
  version?: string;
}
/** What is running, for links to your release and commit. */
export interface Deployment {
  commit?: string;
  release?: string;
}
export interface AgentRequest {
  /** A type your application defines, such as `room_rates.update`. Never the user's words. */
  type: string;
  /** The records the user asked about. */
  records?: readonly RecordRef[];
  /** A short text the user agreed to have recorded. Kept only when `captureRequestSummary` is on as well. */
  summary?: { text: string; consent: { policy: string } };
}
export interface Policy {
  id: string;
  version?: string;
}
export interface RunInput {
  requestedBy: Party;
  request: AgentRequest;
  tenant?: { id: EntityId; name?: string };
  model?: AgentModel;
  /** Defaults to a new id. */
  runId?: string;
  /** Groups the run with the request and jobs around it. Defaults to the run id. */
  operationId?: string;
  parentEventId?: string;
  requestId?: string;
  /** W3C trace id (32 hex digits), for example from OpenTelemetry's `spanContext().traceId`. */
  traceId?: string;
}
export interface ApprovalRequest {
  /** Defaults to a new id. */
  approvalId?: string;
  /** The tool the approval is for. */
  tool?: string;
  /** The records the approval is for. A reader compares them with the records of each attempt. */
  records?: readonly RecordRef[];
  policy?: Policy;
}
export interface ApprovalDecision extends ApprovalRequest {
  approvalId: string;
  decision: 'approved' | 'rejected' | 'expired' | 'cancelled';
  /** Who decided, from your authenticated session. */
  by: Party;
  reasonCode?: string;
  /** When it was decided. Defaults to now. */
  at?: Date;
}
export interface ToolSpec {
  name: string;
  version?: string;
  /** `write` when the tool can change something. A write also records that it started. */
  effect: 'read' | 'write';
  /** Attempts of one call share it. Defaults to a new id. */
  callId?: string;
  /** The approval your application checked. Recording it here checks nothing. */
  approvalId?: string;
  records?: readonly RecordRef[];
  /** Attempts of this call made before `resume`, in another process. */
  previousAttempts?: number;
}
export interface ErrorSummary {
  name?: string;
  code?: string | number;
  /** The id your error tracker gave the exception, such as Sentry's event id. */
  eventId?: string;
}
export interface AttemptResult {
  /** `success` means the attempt returned. It says nothing about approval or a committed change. */
  outcome: 'success' | 'failure' | 'unknown';
  durationMs?: number;
  error?: ErrorSummary;
}
export interface ToolCall {
  readonly callId: string;
  /** Runs one attempt and records how it ended. The result and the error pass through untouched and are never read into the event. */
  attempt<T>(execute: () => T | Promise<T>): Promise<T>;
  /** Records an attempt you ran yourself. */
  record(result: AttemptResult): void;
  /** Records that your application refused the call, so the tool did not run. */
  deny(reason?: { policy?: Policy; reasonCode?: string; by?: Party }): void;
}
export interface OutputBase {
  record: RecordRef;
  callId?: string;
  approvalId?: string;
  /** Names of the changed fields. Values belong on your own business event. */
  changedFields?: readonly string[];
  effect?: 'create' | 'update' | 'delete';
}
export type Output =
  | (OutputBase & { state: 'proposed' | 'unknown' })
  | (OutputBase & { state: 'not_committed' | 'rolled_back'; confirmation?: Confirmation })
  | (OutputBase & { state: 'committed'; confirmation: Confirmation; version?: string | number; previousVersion?: string | number });
/** What your system of record said. Send it after the transaction settled. */
export interface Confirmation {
  /** The system that confirmed it, such as `reservations-db`. */
  source: string;
  at: Date;
  /** The id of your own event for the business change. */
  eventId?: string;
}
export interface RunResult {
  outcome: 'success' | 'failure' | 'partial' | 'denied' | 'unknown';
  error?: ErrorSummary;
  /** Counts of model input and output units (tokens). */
  usage?: { input?: number; output?: number; cachedInput?: number };
  cost?: {
    /** What the provider billed. `source` names where the amount came from, such as `provider-invoice`. */
    measured?: { amount: string | number; currency: string; source: string };
    /** What you calculated. `method` names the calculation, such as `price-list-2026-12`. */
    estimated?: { amount: string | number; currency: string; method: string };
  };
}
/** Plain JSON to continue a run elsewhere. Keep it on your server: it names the requester and the tenant. */
export interface RunCarrier {
  v: 1;
  runId: string;
  operationId: string;
  startedEventId: string;
  requestedBy: Party;
  tenant?: { id: EntityId; name?: string };
  model?: AgentModel;
  requestId?: string;
  traceId?: string;
}
export interface AgentRun {
  readonly runId: string;
  /** Records that approval was asked for. Returns the approval id. */
  requestApproval(request?: ApprovalRequest): string;
  /** Records a decision your application already made and enforced. */
  recordApproval(decision: ApprovalDecision): void;
  tool(spec: ToolSpec): ToolCall;
  /** A tool function that records one attempt per call. `describe` picks ids from the arguments; nothing else is read. */
  wrap<A extends unknown[], R>(
    spec: Omit<ToolSpec, 'previousAttempts'>,
    execute: (...args: A) => R | Promise<R>,
    describe?: (...args: A) => Pick<ToolSpec, 'callId' | 'approvalId' | 'records'>,
  ): (...args: A) => Promise<R>;
  /** Records one record the run proposed or changed. */
  output(output: Output): void;
  finish(result: RunResult): void;
  carrier(): RunCarrier;
}
export interface AgentAuditOptions {
  client: Logbird;
  agent: AgentIdentity;
  model?: AgentModel;
  deployment?: Deployment;
  /** Allows `request.summary` for runs that carry consent. Off by default. */
  captureRequestSummary?: boolean;
  /** Returns the id your error tracker gave an exception. Called for each failed `attempt`. */
  errorEventId?: (error: unknown) => string | undefined;
  onError?: (error: LogbirdError) => void;
}
export interface AgentAudit {
  run(input: RunInput): AgentRun;
  /** Continues a run from its carrier. Throws a TypeError for anything else, so events never join the wrong run. */
  resume(carrier: RunCarrier): AgentRun;
}

type Fields = Record<string, unknown>;

const CODE = /^[\w.:/@+#-]{1,128}$/;
const TRACE_ID = /^(?!0{32})[\da-f]{32}$/;
const DECIMAL = /^\d{1,12}(?:\.\d{1,12})?$/;
const SUMMARY_LENGTH = 500;
const redactSummary = redact({ values: { builtins: { email: true, phone: true, iban: true, ipv4: true } } });

/**
 * Copies named fields into an event, one by one. A value that is not the expected short code, id or number is left
 * out and its name is recorded under `metadata.agent.omitted`, so free text cannot arrive in a field meant for a code.
 */
class Copier {
  readonly omitted: string[] = [];
  private keep<T>(field: string, value: unknown, accept: (value: unknown) => T | undefined): T | undefined {
    if (value === undefined || value === null) return undefined;
    const kept = accept(value);
    if (kept === undefined) this.omitted.push(field);
    return kept;
  }
  code(field: string, value: unknown) {
    return this.keep(field, value, (v) => {
      const text = typeof v === 'number' && Number.isFinite(v) ? String(v) : v;
      return typeof text === 'string' && CODE.test(text) ? text : undefined;
    });
  }
  id(field: string, value: unknown) {
    return this.keep(field, value, (v) =>
      (typeof v === 'string' && v.trim() && v.length <= 250) || (typeof v === 'number' && Number.isFinite(v)) ? (v as EntityId) : undefined,
    );
  }
  /** A display name. One that holds an address is left out. */
  name(field: string, value: unknown) {
    return this.keep(field, value, (v) => (typeof v === 'string' && v.length <= 128 && !/[@＠﹫]/.test(v) ? v : undefined));
  }
  count(field: string, value: unknown) {
    return this.keep(field, value, (v) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : undefined));
  }
  duration(field: string, value: unknown) {
    return this.keep(field, value, (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined));
  }
  amount(field: string, value: unknown) {
    return this.keep(field, value, (v) => {
      const text = typeof v === 'number' ? (/e/i.test(String(v)) ? v.toFixed(12) : String(v)) : v;
      return typeof text === 'string' && DECIMAL.test(text) ? text : undefined;
    });
  }
  instant(field: string, value: unknown) {
    return this.keep(field, value, (v) => (v instanceof Date && Number.isFinite(v.getTime()) ? v.toISOString() : undefined));
  }
  choice<T extends string>(field: string, value: unknown, choices: readonly T[]) {
    return this.keep(field, value, (v) => (choices.includes(v as T) ? (v as T) : undefined));
  }
  party(field: string, value: Party | undefined) {
    if (!value) return undefined;
    const id = this.id(`${field}.id`, value.id);
    return id === undefined ? undefined : compact({ type: this.code(`${field}.type`, value.type), id, name: this.name(`${field}.name`, value.name) });
  }
  records(field: string, values: readonly RecordRef[] | undefined) {
    return (values ?? []).flatMap((value) => {
      const type = this.code(`${field}.type`, value.type);
      const id = this.id(`${field}.id`, value.id);
      return type === undefined || id === undefined ? [] : [compact({ type, id, name: this.name(`${field}.name`, value.name) })];
    });
  }
  policy(field: string, value: Policy | undefined) {
    return value && compact({ id: this.code(`${field}.id`, value.id), version: this.code(`${field}.version`, value.version) });
  }
  error(value: ErrorSummary | undefined) {
    return (
      value &&
      compact({
        name: this.code('error.name', value.name),
        code: this.code('error.code', value.code),
        eventId: this.code('error.eventId', value.eventId),
      })
    );
  }
}

/** Without undefined values, so an absent field never erases a client default. */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

/**
 * Records what an AI agent did for a user, as ordinary Logbird events. It observes: your application authorizes every
 * call, asks for approval and performs every change. Recording never throws and never changes a tool's result.
 *
 * Events hold ids, codes, counts and times. There is no field for a prompt, a model's reasoning, or a tool's input or
 * output, and unknown properties are not copied.
 */
export function agentAudit(options: AgentAuditOptions): AgentAudit {
  const { client, agent, deployment, errorEventId, onError } = options;
  if (!client || typeof client.track !== 'function') throw new TypeError('agentAudit: `client` must be a Logbird client.');
  if (!CODE.test(agent?.id ?? '') || !CODE.test(agent?.version ?? ''))
    throw new TypeError('agentAudit: `agent.id` and `agent.version` must be codes without spaces, at most 128 characters.');
  const captureSummary = options.captureRequestSummary === true;
  function notify(error: unknown): void {
    try {
      report(onError, error, client);
    } catch {
      // A client from an SDK without this queue. The run goes on, and `onError` still hears of it.
      report(onError, error);
    }
  }

  function open(run: RunCarrier) {
    const attempts = new Map<string, number>();
    const executor = (copy: Copier) => compact({ type: 'agent', id: agent.id, name: copy.name('agent.name', agent.name) });

    /** Builds and queues one event. A failure is reported through `onError` and never reaches the caller. */
    function record(action: string, outcome: string, build: (copy: Copier) => Partial<EventInput> & { agent?: Fields }, id = uuidv7()): void {
      try {
        const copy = new Copier();
        const { agent: details, context, metadata, ...event } = build(copy);
        const model = run.model;
        client.track(
          compact({
            id,
            action,
            outcome,
            // Built only when the event does not bring its own, so `omitted` never names a field of another party.
            actor: 'actor' in event ? undefined : copy.party('requestedBy', run.requestedBy),
            executor: 'executor' in event ? undefined : executor(copy),
            tenant: run.tenant && compact({ id: run.tenant.id, name: copy.name('tenant.name', run.tenant.name) }),
            ...event,
            context: compact({
              operationId: run.operationId,
              requestId: run.requestId,
              traceId: run.traceId,
              parentEventId: run.startedEventId,
              ...context,
            }),
            metadata: compact({
              ...metadata,
              deployment:
                deployment &&
                compact({ commit: copy.code('deployment.commit', deployment.commit), release: copy.code('deployment.release', deployment.release) }),
              agent: compact({
                schema: AGENT_SCHEMA,
                runId: run.runId,
                version: agent.version,
                model:
                  model &&
                  compact({
                    provider: copy.code('model.provider', model.provider),
                    id: copy.code('model.id', model.id),
                    version: copy.code('model.version', model.version),
                  }),
                ...details,
                omitted: copy.omitted.length ? [...new Set(copy.omitted)].join(',') : undefined,
              }),
            }),
          }) as EventInput,
          { preserveId: true },
        );
      } catch (error) {
        notify(error);
      }
    }

    function approvalFields(copy: Copier, approvalId: string, request: ApprovalRequest) {
      const records = copy.records('approval.records', request.records);
      return {
        targets: records.length ? records : undefined,
        approval: compact({
          id: copy.code('approval.id', approvalId),
          tool: copy.code('approval.tool', request.tool),
          policy: copy.policy('approval.policy', request.policy),
          records: request.records?.length,
        }),
      };
    }

    function tool(spec: ToolSpec): ToolCall {
      const callId = codeOr(spec.callId, uuidv7);
      if (spec.previousAttempts !== undefined && !attempts.has(callId)) attempts.set(callId, Math.max(0, Math.trunc(spec.previousAttempts) || 0));
      const next = () => {
        const attempt = (attempts.get(callId) ?? 0) + 1;
        attempts.set(callId, attempt);
        return attempt;
      };
      const send = (
        action: string,
        outcome: string,
        attempt: number | undefined,
        extra: (copy: Copier) => { agent?: Fields; metadata?: Fields } = () => ({}),
      ) =>
        record(action, outcome, (copy) => {
          const records = copy.records('tool.records', spec.records);
          const { agent: more, metadata } = extra(copy);
          return {
            targets: records.length ? records : undefined,
            executor: compact({ ...executor(copy), jobId: callId, attempt }),
            metadata,
            agent: {
              tool: compact({
                name: copy.code('tool.name', spec.name),
                version: copy.code('tool.version', spec.version),
                effect: copy.choice('tool.effect', spec.effect, ['read', 'write']),
                callId,
                attempt,
                records: spec.records?.length,
              }),
              ...(spec.approvalId === undefined ? {} : { approval: compact({ id: copy.code('tool.approvalId', spec.approvalId) }) }),
              ...more,
            },
          };
        });
      const ended = (attempt: number, result: AttemptResult) =>
        send(AGENT_ACTIONS.toolAttempted, attemptOutcome(result.outcome), attempt, (copy) => ({
          metadata: compact({ error: copy.error(result.error) }),
          agent: compact({ durationMs: copy.duration('durationMs', result.durationMs) }),
        }));
      return {
        callId,
        async attempt(execute) {
          const attempt = next();
          if (spec.effect === 'write') send(AGENT_ACTIONS.toolStarted, 'unknown', attempt);
          const from = performance.now();
          try {
            const value = await execute();
            ended(attempt, { outcome: 'success', durationMs: performance.now() - from });
            return value;
          } catch (error) {
            const { name, code } = summarizeError(error);
            ended(attempt, { outcome: 'failure', durationMs: performance.now() - from, error: { name, code, eventId: trackerId(error) } });
            throw error;
          }
        },
        record: (result) => {
          ended(next(), result);
        },
        deny: (reason = {}) => {
          send(AGENT_ACTIONS.toolDenied, 'denied', undefined, (copy) => ({
            agent: {
              denial: compact({
                by: copy.party('denial.by', reason.by),
                policy: copy.policy('denial.policy', reason.policy),
                reasonCode: copy.code('denial.reasonCode', reason.reasonCode),
              }),
            },
          }));
        },
      };
    }

    function trackerId(error: unknown): string | undefined {
      try {
        return errorEventId?.(error);
      } catch (failure) {
        notify(failure);
        return undefined;
      }
    }

    const api: AgentRun = {
      runId: run.runId,
      requestApproval(request = {}) {
        const approvalId = codeOr(request.approvalId, uuidv7);
        record(AGENT_ACTIONS.approvalRequested, 'unknown', (copy) => {
          const { targets, approval } = approvalFields(copy, approvalId, request);
          return { targets, agent: { approval } };
        });
        return approvalId;
      },
      recordApproval(decision) {
        const outcome = decision.decision === 'approved' ? 'success' : 'denied';
        record(AGENT_ACTIONS.approvalDecided, outcome, (copy) => {
          const { targets, approval } = approvalFields(copy, decision.approvalId, decision);
          return {
            targets,
            // The person who decided caused this event. The agent did not perform it, and no one is named by default.
            actor: copy.party('approval.by', decision.by),
            executor: undefined,
            occurredAt: copy.instant('approval.at', decision.at),
            agent: {
              approval: {
                ...approval,
                decision: copy.choice('approval.decision', decision.decision, ['approved', 'rejected', 'expired', 'cancelled']),
                ...compact({ reasonCode: copy.code('approval.reasonCode', decision.reasonCode) }),
              },
            },
          };
        });
      },
      tool,
      wrap(spec, execute, describe) {
        return (...args) => {
          let described: Pick<ToolSpec, 'callId' | 'approvalId' | 'records'> = {};
          try {
            described = describe?.(...args) ?? {};
          } catch (error) {
            notify(error);
          }
          return tool({ ...spec, ...compact(described) }).attempt(() => execute(...args));
        };
      },
      output(output) {
        const confirmation = 'confirmation' in output ? output.confirmation : undefined;
        record(AGENT_ACTIONS.outputRecorded, 'unknown', (copy) => {
          const [target] = copy.records('output.record', [output.record]);
          const source = copy.code('output.confirmation.source', confirmation?.source);
          const at = copy.instant('output.confirmation.at', confirmation?.at);
          let state = copy.choice('output.state', output.state, ['proposed', 'committed', 'not_committed', 'rolled_back', 'unknown']) ?? 'unknown';
          // A commit is a statement of the system of record. Without its name and time it is only a claim.
          if (state === 'committed' && (source === undefined || at === undefined || target === undefined)) {
            state = 'unknown';
            copy.omitted.push('output.confirmation');
          }
          const committed = state === 'committed' && output.state === 'committed' ? output : undefined;
          return {
            outcome: { committed: 'success', not_committed: 'failure', rolled_back: 'failure', proposed: 'unknown', unknown: 'unknown' }[state],
            targets: target && [target],
            changes: output.changedFields?.length ? output.changedFields.map((field) => ({ field: String(field).slice(0, 256) })) : undefined,
            metadata:
              state === 'proposed' || !target
                ? undefined
                : {
                    commit: compact({
                      record: { type: target.type, id: target.id },
                      state,
                      at,
                      effect: copy.choice('output.effect', output.effect, ['create', 'update', 'delete']),
                      version: copy.code('output.version', committed?.version),
                      previousVersion: copy.code('output.previousVersion', committed?.previousVersion),
                    }),
                  },
            agent: {
              output: compact({
                state,
                callId: copy.code('output.callId', output.callId),
                confirmedBy: source,
                eventId: copy.id('output.confirmation.eventId', confirmation?.eventId),
              }),
              ...(output.approvalId === undefined ? {} : { approval: compact({ id: copy.code('output.approvalId', output.approvalId) }) }),
            },
          };
        });
      },
      finish(result) {
        const outcome = ['success', 'failure', 'partial', 'denied'].includes(result.outcome) ? result.outcome : 'unknown';
        record(AGENT_ACTIONS.runFinished, outcome, (copy) => {
          const { usage } = result;
          const { measured, estimated } = result.cost ?? {};
          const cost = <T extends string>(basis: string, value: { amount: string | number; currency: string } | undefined, by: T, from: unknown) => {
            const amount = copy.amount(`cost.${basis}.amount`, value?.amount);
            const currency = copy.code(`cost.${basis}.currency`, value?.currency);
            const origin = copy.code(`cost.${basis}.${by}`, from);
            // An amount whose currency or origin is missing cannot be read as money.
            if (amount !== undefined && currency !== undefined && origin !== undefined) return { amount, currency, [by]: origin };
            if (value) copy.omitted.push(`cost.${basis}`);
            return undefined;
          };
          return {
            metadata: compact({ error: copy.error(result.error) }),
            agent: compact({
              usage:
                usage &&
                compact({
                  input: copy.count('usage.input', usage.input),
                  output: copy.count('usage.output', usage.output),
                  cachedInput: copy.count('usage.cachedInput', usage.cachedInput),
                }),
              cost:
                (measured || estimated) &&
                compact({
                  measured: cost('measured', measured, 'source', measured?.source),
                  estimated: cost('estimated', estimated, 'method', estimated?.method),
                }),
            }),
          };
        });
      },
      carrier: () => structuredClone(run),
    };
    return { api, record };

    function codeOr(value: unknown, fallback: () => string): string {
      return typeof value === 'string' && CODE.test(value) ? value : fallback();
    }
    function attemptOutcome(value: string): string {
      return value === 'success' || value === 'failure' ? value : 'unknown';
    }
  }

  return {
    run(input) {
      const runId = typeof input.runId === 'string' && CODE.test(input.runId) ? input.runId : uuidv7();
      const { requestedBy, request, tenant } = input;
      const run: RunCarrier = compact({
        v: 1 as const,
        runId,
        operationId: typeof input.operationId === 'string' && input.operationId.trim() && input.operationId.length <= 256 ? input.operationId : runId,
        startedEventId: uuidv7(),
        requestedBy: compact({ type: requestedBy?.type, id: requestedBy?.id, name: requestedBy?.name }),
        tenant: tenant && compact({ id: tenant.id, name: tenant.name }),
        model: input.model ?? options.model,
        requestId: input.requestId,
        traceId: typeof input.traceId === 'string' && TRACE_ID.test(input.traceId) ? input.traceId : undefined,
      });
      const { api, record } = open(run);
      record(
        AGENT_ACTIONS.runStarted,
        'unknown',
        (copy) => {
          if (input.traceId !== undefined && run.traceId === undefined) copy.omitted.push('traceId');
          const records = copy.records('request.records', request?.records);
          const consentPolicy = captureSummary ? copy.code('request.summary.consent', request?.summary?.consent?.policy) : undefined;
          const text = request?.summary?.text;
          const summary =
            typeof text === 'string' && consentPolicy !== undefined
              ? redactSummary({ action: '', description: text.slice(0, SUMMARY_LENGTH) }).description
              : undefined;
          return {
            targets: records.length ? records : undefined,
            context: { parentEventId: input.parentEventId },
            agent: {
              request: compact({
                type: copy.code('request.type', request?.type),
                records: request?.records?.length,
                ...(summary === undefined ? {} : { summary, consentPolicy }),
              }),
            },
          };
        },
        run.startedEventId,
      );
      return api;
    },
    resume(carrier) {
      const valid =
        carrier?.v === 1 &&
        [carrier.runId, carrier.operationId, carrier.startedEventId].every((id) => typeof id === 'string' && id.length > 0 && id.length <= 256) &&
        carrier.requestedBy?.id !== undefined;
      if (!valid) throw new TypeError('agentAudit: this is not a run carrier.');
      return open(structuredClone(carrier)).api;
    },
  };
}
