import { createLinks, type DeepLink, type Destination } from '@logbird/agents/links';
import { summarizeRuns, type Uncertainty } from '@logbird/agents/read';
import { type AuditEvent, LogbirdError, SERVER_DEFAULT_RANGE, TrailQueryError, trailQuery } from '@logbird/sdk/read';
import { InvestigationError, ScopedReader, type ReaderOptions } from './reader';

export interface InvestigatorOptions extends ReaderOptions {
  /** Where trace, error, commit and release links point. None by default. */
  links?: readonly Destination[];
  /** Includes before and after values of changes. Off by default: only field names are returned. */
  changeValues?: boolean;
}
export const LIMITS = {
  searchEvents: 50,
  /** Events read for one operation. */
  operationEvents: 200,
  parents: 20,
  text: 256,
  listItems: 20,
  /** Characters of one answer. */
  answer: 100_000,
} as const;

export interface EventCitation {
  eventId: string;
  timestamp: string;
  receivedAt: string;
  action: string;
  outcome: string;
  description: string;
  actor: { type: string; id: string; name: string } | null;
  executor: { type: string; id: string; name: string; attempt: number } | null;
  records: { type: string; id: string; name: string }[];
  changes: { field: string; before?: string; after?: string }[];
  operationId: string;
  parentEventId: string;
  links: DeepLink[];
  /** Names of the lists cut to `LIMITS.listItems`. */
  cut?: string[];
}
export interface SearchInput {
  q?: string;
  actorId?: string;
  record?: { type: string; id: string };
  operationId?: string;
  from?: string;
  to?: string;
  order?: 'asc' | 'desc';
  limit?: number;
  cursor?: string;
}
export interface OperationInput {
  operationId: string;
  from?: string;
  to?: string;
}

const shorten = (value: string, length: number = LIMITS.text) =>
  value.length > length ? `${value.slice(0, length - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : value;
const REPORTED: Uncertainty = {
  code: 'producer_reported',
  message: 'Events are what applications reported. Logbird does not check them against your systems.',
  eventIds: [],
};
const DAY = 86_400_000;

/** The reads behind the MCP tools. Each answer cites its events and says what it could not establish. */
export class Investigator {
  private readonly reader: ScopedReader;
  private readonly links: (event: AuditEvent) => DeepLink[];
  private readonly changeValues: boolean;

  constructor(options: InvestigatorOptions) {
    this.reader = new ScopedReader(options);
    this.links = createLinks(options.links ?? []);
    this.changeValues = options.changeValues === true;
  }

  async coverage(signal?: AbortSignal) {
    const horizon = await this.reader.horizon(signal);
    const { mask = [], ...scope } = this.reader.scope;
    return {
      scope,
      masks: mask,
      changeValues: this.changeValues,
      retentionDays: horizon.retentionDays,
      oldestEventAt: horizon.oldestEventAt,
      limits: { searchEvents: LIMITS.searchEvents, operationEvents: LIMITS.operationEvents },
      uncertainty: [
        REPORTED,
        {
          code: 'history_bounded',
          message: 'Events before `oldestEventAt` are not stored in this scope. Their absence does not show that nothing happened.',
          eventIds: [],
        },
      ],
    };
  }

  async search(input: SearchInput, signal?: AbortSignal) {
    const { q, actorId, record, operationId, from, to } = input;
    const terms = [q === undefined ? '' : `(${q})`, operationId === undefined ? '' : operationTerm(operationId)].filter(Boolean);
    if (to !== undefined && from === undefined) throw new InvestigationError('range_invalid', 'Give `from` together with `to`.');
    // trailQuery checks `q` on its own first, so it cannot close the parentheses around it.
    if (q !== undefined) trailQuery({ q, range: SERVER_DEFAULT_RANGE });
    const page = await this.reader.search(
      {
        ...trailQuery({
          q: terms.join(' AND ') || 'timestamp:*',
          ...(actorId === undefined ? {} : { actor: actorId }),
          ...(record === undefined ? {} : { target: record }),
          range: from === undefined ? SERVER_DEFAULT_RANGE : { from, ...(to === undefined ? {} : { to }) },
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        }),
        order: input.order ?? 'desc',
        limit: Math.min(input.limit ?? 20, LIMITS.searchEvents),
      },
      signal,
    );
    const uncertainty = [REPORTED];
    const doubt = (code: string, message: string) => uncertainty.push({ code, message, eventIds: [] });
    if (from === undefined) doubt('window_defaulted', 'No `from` was given, so only the 24 hours in `range` were searched.');
    if (page.nextCursor)
      doubt('more_events', 'More events match. If there is a `nextCursor`, send it with the same filters, and `range` as `from` and `to`.');
    if (page.totalExact === false) doubt('total_is_minimum', 'The total is a lower bound.');
    if (!page.data.length) doubt('nothing_found', 'No event in this scope and window matches. That does not show that nothing happened.');
    return {
      range: page.range ?? null,
      total: page.total,
      totalExact: page.totalExact !== false,
      nextCursor: page.nextCursor,
      events: page.data.map((event) => this.cite(event)),
      uncertainty,
    };
  }

  async event(id: string, signal?: AbortSignal) {
    const detail = await this.reader.event(id, signal);
    if (!detail)
      return {
        event: null,
        parents: [],
        childCount: 0,
        operationSize: 0,
        uncertainty: [{ code: 'not_found', message: 'No event with this id is stored in this scope. It may exist outside it.', eventIds: [] }],
      };
    const { event } = detail;
    const parents = detail.parents.slice(-LIMITS.parents);
    const uncertainty = [REPORTED];
    if (parents.length < detail.parents.length)
      uncertainty.push({ code: 'parents_cut', message: `Only the ${LIMITS.parents} nearest causes are listed.`, eventIds: [] });
    const first = parents[0] ?? event;
    if (parents.length === detail.parents.length && first.context.parentEventId)
      uncertainty.push({
        code: 'cause_missing',
        message: 'The earliest event names a cause that is not stored in this scope.',
        eventIds: [first.id],
      });
    return {
      event: this.cite(event),
      parents: parents.map((parent) => this.cite(parent)),
      childCount: detail.childCount,
      operationSize: detail.operationSize,
      uncertainty,
    };
  }

  /** One operation: its agent runs, read by the rules of `@logbird/agents/read`, and its other events. */
  async operation(input: OperationInput, signal?: AbortSignal) {
    const { operationId } = input;
    const horizon = await this.reader.horizon(signal);
    const uncertainty: Uncertainty[] = [REPORTED];
    const doubt = (code: string, message: string) => uncertainty.push({ code, message, eventIds: [] });
    const from = input.from ?? horizon.oldestEventAt;
    // An event can be dated up to a day after Logbird received it.
    const to = input.to ?? new Date(Date.now() + DAY).toISOString();
    const events: AuditEvent[] = [];
    let complete = true;
    if (from !== null) {
      let cursor: string | undefined;
      do {
        const page = await this.reader.search({ q: operationTerm(operationId), from, to, order: 'asc', limit: 100, cursor }, signal);
        events.push(...page.data);
        cursor = page.nextCursor ?? undefined;
        complete = cursor === undefined;
      } while (cursor !== undefined && events.length < LIMITS.operationEvents);
    }
    if (!complete) doubt('operation_cut', `Only the first ${events.length} events were read. Later approvals, results or failures may be missing.`);
    if (input.from !== undefined || input.to !== undefined) doubt('window_limited', 'Only events inside the given window were read.');
    if (!events.length)
      doubt('nothing_found', 'No event of this operation is stored in this scope and window. That does not show that nothing happened.');
    const { target, actionPrefixes } = this.reader.scope;
    if (target || actionPrefixes)
      doubt('scope_partial', 'The scope covers only some records or actions, so events of this operation can be missing, approvals included.');
    doubt('not_a_snapshot', 'Events can still arrive for this operation.');

    const runs = summarizeRuns(events);
    const inRuns = new Set(runs.flatMap((run) => run.eventIds));
    return {
      operationId,
      window: { from, to },
      complete,
      runs,
      /** What the runs do not cover, such as your own business events. */
      otherEventIds: events.filter((event) => !inRuns.has(event.id)).map((event) => event.id),
      events: events.map((event) => this.cite(event)),
      uncertainty,
    };
  }

  private cite(event: AuditEvent): EventCitation {
    const { listItems } = LIMITS;
    const cut = [event.targets.length > listItems ? 'records' : '', event.changes.length > listItems ? 'changes' : ''].filter(Boolean);
    return {
      eventId: event.id,
      timestamp: event.timestamp,
      receivedAt: event.receivedAt,
      action: event.action,
      outcome: shorten(event.outcome),
      description: shorten(event.description),
      actor: event.actor && { type: event.actor.type, id: event.actor.id, name: shorten(event.actor.name) },
      executor: event.executor && {
        type: event.executor.type,
        id: event.executor.id,
        name: shorten(event.executor.name),
        attempt: event.executor.attempt,
      },
      records: event.targets.slice(0, listItems).map(({ type, id, name }) => ({ type, id, name: shorten(name) })),
      changes: event.changes
        .slice(0, listItems)
        .map(({ field, before, after }) => (this.changeValues ? { field, before: shorten(before), after: shorten(after) } : { field })),
      operationId: event.context.operationId,
      parentEventId: event.context.parentEventId,
      links: this.links(event),
      ...(cut.length ? { cut } : {}),
    };
  }
}

const operationTerm = (id: string) => {
  if (!id.trim()) throw new InvestigationError('input_invalid', '`operationId` is empty.');
  // The query language's quoting: an unescaped `*` at the end would match every id with that prefix.
  return `operation:"${id.replace(/["\\*]/g, '\\$&').replaceAll('\r', '\\r')}"`;
};

/** The code and message of a failure, without anything the server or the transport said. */
export function describeFailure(error: unknown): { code: string; message: string } {
  if (error instanceof InvestigationError) return { code: error.code, message: error.message };
  if (error instanceof TrailQueryError) return { code: 'query_invalid', message: shorten(error.message, 400) };
  if (error instanceof LogbirdError) {
    if (error.status === 422)
      return { code: 'query_refused', message: 'Logbird refused the query. It may be invalid, or it may filter on a masked field.' };
    if (error.status === 429) return { code: 'rate_limited', message: 'Too many reads. Wait before trying again.' };
    return { code: error.code, message: error.message };
  }
  return { code: 'failed', message: 'The read failed.' };
}
