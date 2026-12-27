import * as ch from '@logbird/clickhouse';
import {
  type AuditEvent,
  type CaseSearch,
  type CaseSearchResponse,
  caseSearchSchema,
  compileQuestion,
  eventDetailSchema,
  historyHorizonSchema,
  inOperations,
  publicSearchQuerySchema,
  QUESTION_LIMITS,
  type QuestionPlan,
  type RelatedEvidenceResponse,
  searchResponseSchema,
  type SupportLookup,
  type SupportLookupResponse,
} from '@logbird/contracts';
import { quoteQueryValue } from '@logbird/contracts/record-selector';
import { retentionPaused } from '@logbird/database';
import { affectedRecords, changeAttribution, createEvidence, type Evidence, traceCause } from '@logbird/investigation';
import { collectEvidence } from '@logbird/investigation/collect';
import type { ReadOptions } from '@logbird/sdk/read';
import { eventMeetsQuestion, evidenceGaps, gapList, readChanges } from './case-changes';
import { clickhouse } from './clickhouse';
import { readerClient } from './data-routes';
import { ApiError } from './errors';

const DAY_MS = 86_400_000;
/** Without a start, a support search covers this much time before its end. */
const DEFAULT_WINDOW_MS = 30 * DAY_MS;
const STORE = { from: '1900-01-01T00:00:00.000Z', to: '2299-12-31T23:59:59.999Z' };
/** A value group stays inside the query limits (64 terms, 4096 bytes) next to the terms around it. */
const GROUP = { terms: 40, bytes: 2500 };
const RELATED = { rounds: 2, maxReads: 40, maxEvents: 200, windowMs: 30 * DAY_MS, timeoutMs: 20_000 };

/** Where a case reads: always one tenant and one environment, whoever asks and whatever the query says. */
export interface CaseScope {
  projectId: string;
  retentionDays: number;
  tenantId: string;
  environment: string;
}

const inEnvironment = (scope: CaseScope, q: string) => `env:${quoteQueryValue(scope.environment)} AND (${q})`;
/** The tenant is a read scope, applied outside the query; the environment is a term around it. */
function search(scope: CaseScope, q: string, page: { from: string; to: string; limit: number; order: 'asc' | 'desc'; cursor?: string }) {
  const tenant = { tenantId: scope.tenantId };
  return ch.searchEvents(readerClient(tenant), scope.projectId, { ...page, q: inEnvironment(scope, q) }, undefined, tenant);
}

function windowOf(input: { from?: string; to?: string }) {
  const to = input.to ? Date.parse(input.to) : Date.now();
  const from = input.from ? Date.parse(input.from) : to - DEFAULT_WINDOW_MS;
  if (from >= to) throw new ApiError(422, 'validation_error', 'The range must start before it ends.');
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

function groups(values: readonly string[]): string[][] {
  const result: string[][] = [];
  let bytes = 0;
  for (const value of values) {
    const size = Buffer.byteLength(quoteQueryValue(value)) + 4;
    const last = result.at(-1);
    if (last && last.length < GROUP.terms && bytes + size <= GROUP.bytes) {
      last.push(value);
      bytes += size;
    } else {
      result.push([value]);
      bytes = size;
    }
  }
  return result;
}

/**
 * Reads the named events as they are now. An id that is not in the answer is not stored, belongs to another tenant or
 * environment, or is past the project's retention: the answer never says which. Retention counts from the policy, not
 * from when the cleanup last ran, and does not apply while a `retention_pause` holds. ClickHouse's storage limit does.
 */
export async function readCaseEvents(scope: CaseScope, ids: readonly string[]): Promise<Map<string, AuditEvent>> {
  const cutoff = (await retentionPaused(scope.projectId)) ? Number.NEGATIVE_INFINITY : Date.now() - scope.retentionDays * DAY_MS;
  const found = new Map<string, AuditEvent>();
  for (const group of groups([...new Set(ids)])) {
    const page = await search(scope, `id:(${group.map(quoteQueryValue).join(' OR ')})`, { ...STORE, limit: GROUP.terms, order: 'asc' });
    for (const event of page.data) if (Date.parse(event.timestamp) >= cutoff) found.set(event.id, event);
  }
  return found;
}

export const evidenceOf = (scope: CaseScope, events: Iterable<AuditEvent>): Evidence =>
  createEvidence({
    scope: { tenant: scope.tenantId, environment: scope.environment },
    events: [...events],
    interpret: changeAttribution,
    reads: [],
    horizon: null,
  });

export const historyHorizon = async (scope: CaseScope) => {
  const tenant = { tenantId: scope.tenantId };
  return historyHorizonSchema.parse({
    retentionDays: scope.retentionDays,
    oldestEventAt: await ch.oldestVisibleEvent(readerClient(tenant), scope.projectId, tenant),
  });
};

/** Runs a question or an edited query inside the case and says exactly what was run. */
export async function searchCase(scope: CaseScope, input: CaseSearch): Promise<CaseSearchResponse> {
  const { question, order, limit, cursor, ...rest } = caseSearchSchema.parse(input);
  const range = windowOf(rest);
  const plan: QuestionPlan = question ? compileQuestion(question) : { q: rest.q as string, limits: ['edited_query'] };
  // On its own first: the query must stand without the terms around it, and an error then points into what the reader wrote.
  ch.compileQuery(plan.q);
  let { q } = plan;
  let firstStep: CaseSearchResponse['firstStep'] = null;
  const startedAt = new Map<string, string>();
  if (plan.operationsFrom) {
    const first = await search(scope, plan.operationsFrom, { ...range, limit: 200, order: 'desc' });
    for (const event of first.data) startedAt.set(event.context.operationId, event.timestamp); // newest first: the earliest stays
    const [operations = []] = groups([...startedAt.keys()]);
    firstStep = { q: plan.operationsFrom, operations: operations.length, complete: !first.nextCursor && operations.length === startedAt.size };
    if (operations.length) q = inOperations(q, operations);
  }
  // Without an operation to look in, nothing can have failed after the action.
  const page =
    firstStep?.operations === 0
      ? { data: [], nextCursor: null, total: 0, totalExact: true, range }
      : await search(scope, q, { ...range, limit, order, cursor });
  const changes = question && readChanges(evidenceOf(scope, page.data));
  const verdicts = page.data.map((event) => {
    if (!changes) return null;
    const started = startedAt.get(event.context.operationId);
    return started === undefined ? eventMeetsQuestion(question, event, changes) : event.timestamp >= started ? 'yes' : 'no';
  });
  const named = (verdict: 'yes' | 'undecided') => page.data.filter((_, index) => verdicts[index] === verdict).map((event) => event.id);
  return {
    question: question ?? null,
    q,
    firstStep,
    scope: { tenantId: scope.tenantId, environment: scope.environment },
    range: page.range,
    data: page.data,
    nextCursor: page.nextCursor,
    total: page.total,
    totalExact: page.totalExact ?? false,
    matches: verdicts.some((verdict) => verdict !== null) ? { yes: named('yes'), undecided: named('undecided') } : null,
    limits: plan.limits.map((limit) => QUESTION_LIMITS[limit]),
  };
}

/** Finds which customers a reference belongs to. Every workspace member can already read these events. */
export async function lookupReference(projectId: string, input: SupportLookup): Promise<SupportLookupResponse> {
  const value = quoteQueryValue(input.reference);
  const anywhere = ['tenant', 'target', 'actor', 'actor.email', 'operation'].map((field) => `${field}:${value}`).join(' OR ');
  const q = input.environment ? `env:${quoteQueryValue(input.environment)} AND (${anywhere})` : anywhere;
  const page = await ch.searchEvents(clickhouse, projectId, { ...windowOf(input), q, limit: 200, order: 'desc' });
  const found = new Map<string, SupportLookupResponse['data'][number]>();
  for (const event of page.data) {
    if (!event.tenant?.id) continue;
    const key = JSON.stringify([event.tenant.id, event.environment]);
    // Newest first, so the first event seen is the last one that happened.
    const entry = found.get(key) ?? {
      tenant: event.tenant,
      environment: event.environment,
      matched: [],
      records: [],
      lastEvent: { id: event.id, timestamp: event.timestamp },
    };
    found.set(key, entry);
    const records = event.targets.filter((target) => target.id === input.reference);
    const matched = {
      tenant: event.tenant.id === input.reference,
      record: records.length > 0,
      actor: event.actor?.id === input.reference || event.actor?.email === input.reference,
      operation: event.context.operationId === input.reference,
    };
    for (const kind of ['tenant', 'record', 'actor', 'operation'] as const)
      if (matched[kind] && !entry.matched.includes(kind)) entry.matched.push(kind);
    for (const { type, id } of records) if (!entry.records.some((record) => record.type === type)) entry.records.push({ type, id });
  }
  return {
    q,
    range: page.range,
    data: [...found.values()],
    withoutTenant: page.data.filter((event) => !event.tenant?.id).length,
    complete: page.nextCursor === null,
  };
}

/** Lets the investigation package read this server's own store through the same scoped functions as `/v1`. */
function inProcessReader(scope: CaseScope): ReadOptions {
  const tenant = { tenantId: scope.tenantId };
  return {
    endpoint: 'http://in-process.invalid',
    readKey: 'in-process',
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === '/v1/project') return Response.json(await historyHorizon(scope));
      if (url.pathname === '/v1/events') {
        const query = publicSearchQuerySchema.parse(Object.fromEntries(url.searchParams));
        return Response.json(searchResponseSchema.parse(await ch.searchEvents(readerClient(tenant), scope.projectId, query, undefined, tenant)));
      }
      const id = decodeURIComponent(url.pathname.slice('/v1/events/'.length));
      const detail = await ch.getEvent(readerClient(tenant), scope.projectId, id, tenant, clickhouse);
      // The stored original stays out: nothing here needs it.
      return detail ? Response.json(eventDetailSchema.parse({ ...detail, payload: null })) : new Response(null, { status: 404 });
    },
  };
}

/** What events state about one event's causes, effects and records, and the attempts of its job. Bounded, never guessed. */
export async function relatedEvidence(scope: CaseScope, eventId: string, signal: AbortSignal): Promise<RelatedEvidenceResponse> {
  const start = (await readCaseEvents(scope, [eventId])).get(eventId);
  if (!start) throw new ApiError(404, 'not_found', 'Event not found in this case.');
  const at = Date.parse(start.timestamp);
  const range = { from: new Date(at - RELATED.windowMs).toISOString(), to: new Date(at + RELATED.windowMs).toISOString() };
  const deadline = AbortSignal.timeout(RELATED.timeoutMs);
  const collected = await collectEvidence(inProcessReader(scope), {
    scope: { tenant: scope.tenantId, environment: scope.environment },
    events: [eventId],
    range,
    rounds: RELATED.rounds,
    maxReads: RELATED.maxReads,
    maxEvents: RELATED.maxEvents,
    signal: AbortSignal.any([signal, deadline]),
  }).catch((error: unknown) => {
    if (deadline.aborted) throw new ApiError(503, 'query_unavailable', 'Reading the related events took too long. Try again.', undefined, 5);
    throw error;
  });
  const evidence = createEvidence({ ...collected, interpret: changeAttribution });
  const chain = traceCause(evidence, eventId);
  const impact = affectedRecords(evidence, eventId);
  const reasons = new Set(collected.reads.flatMap((read) => (read.reason ? [read.reason] : [])));
  if (chain.effectsNotRead.length) reasons.add('effects_not_all_read');
  const events = new Map(evidence.events);

  const { jobId = '', id: executorId = '' } = start.executor ?? {};
  let retry: RelatedEvidenceResponse['retry'] = null;
  if (jobId) {
    // Job ids are only unique inside one executor.
    const q = [`job:${quoteQueryValue(jobId)}`, ...(executorId ? [`executor:${quoteQueryValue(executorId)}`] : [])].join(' AND ');
    const job = await search(scope, q, { ...range, limit: 100, order: 'asc' });
    if (job.nextCursor) reasons.add('attempt_limit');
    for (const event of job.data) events.set(event.id, event);
    const attempts = job.data.map(({ id, executor, timestamp, action, outcome }) => ({
      eventId: id,
      attempt: executor?.attempt ?? 0,
      timestamp,
      action,
      outcome,
    }));
    const numbers = new Set(attempts.map((entry) => entry.attempt));
    const [low, high] = [Math.min(...numbers), Math.max(...numbers)];
    // An attempt number can be 65,535: list at most a page of the missing ones.
    const missing: number[] = [];
    for (let n = low + 1; n < high && missing.length < 100; n++) if (!numbers.has(n)) missing.push(n);
    retry = { jobId, executorId, attempts, missing };
  }
  return {
    eventId,
    events: [...events.values()],
    causes: chain.causes.flatMap((ref) => (ref.kind === 'event' ? [ref.eventId] : [])),
    causesEnd: chain.end.kind,
    effects: chain.effects.flatMap(({ event, causedBy, depth }) => (event.kind === 'event' ? [{ eventId: event.eventId, causedBy, depth }] : [])),
    records: impact.records.map(({ record, links }) => ({
      record,
      links: links.flatMap(({ relation, event, effect }) => (event.kind === 'event' ? [{ relation, eventId: event.eventId, effect }] : [])),
    })),
    retry,
    // The attempts of the job are listed, not interpreted: only events around the start are.
    gaps: gapList(evidenceGaps(evidence, readChanges(evidence), null)),
    range,
    complete: reasons.size === 0,
    reasons: [...reasons],
  };
}
