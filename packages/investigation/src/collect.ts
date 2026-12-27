import { quoteQueryValue } from '@logbird/contracts/record-selector';
import {
  type AuditEvent,
  type HistoryHorizon,
  iterateAuditTrail,
  LogbirdError,
  type RangeBound,
  readAuditEvent,
  readHistoryHorizon,
  type ReadOptions,
} from '@logbird/sdk/read';
import { type EvidenceInput, instant, type ReadCoverage, type ReadSelector, type RecordRef, type Scope } from './evidence';

/** What the store can hold. `to` is not this machine's clock: an event can be dated up to a day ahead. */
const STORE_START = '1900-01-01T00:00:00.000Z';
const STORE_END = '2299-12-31T23:59:59.999Z';
/** A `parent:` group stays inside the query limits (64 terms, 4096 bytes). */
const PARENTS_PER_READ = 40;
const PARENT_BYTES_PER_READ = 2500;

export interface CollectRequest {
  /** Every read is limited to this tenant and environment, whatever the key could see. */
  scope: Scope;
  /** Where to start: records by their whole history, operations, and single events. */
  records?: readonly RecordRef[];
  operations?: readonly string[];
  events?: readonly string[];
  /** Defaults to everything the key can find: from the history horizon to the end of the store. */
  range?: { from?: RangeBound; to?: RangeBound };
  /**
   * How many times to follow what the last round found: its operations, stated causes and stated effects. Defaults to
   * 3; 0 reads only the start.
   */
  rounds?: number;
  /** Stops starting new reads after this many. Defaults to 100. */
  maxReads?: number;
  /** Stops a read that would hold more events than this in total. Defaults to 5000. */
  maxEvents?: number;
  signal?: AbortSignal;
}
export type Collected = Pick<EvidenceInput, 'scope' | 'events' | 'reads' | 'horizon'> & { unavailable: readonly string[] };

/**
 * Reads the evidence for an investigation with the SDK's own scoped reads, and records what every read covered. A read
 * that fails or meets a limit is reported as incomplete with its reason; the events it returned are kept as evidence.
 * Only an abort, or a horizon that cannot be read when no `range.from` was given, throws.
 *
 * Runs on the server: use a tenant-scoped key, or authorize the caller for `scope.tenant` before you call this.
 */
export async function collectEvidence(reader: ReadOptions, request: CollectRequest): Promise<Collected> {
  const { scope, signal, rounds = 3, maxReads = 100, maxEvents = 5000 } = request;
  if (!scope.tenant || !scope.environment) throw new TypeError('An investigation needs one tenant and one environment');
  if (!request.records?.length && !request.operations?.length && !request.events?.length)
    throw new TypeError('An investigation needs a record, an operation or an event to start from');
  const horizon = await readHorizon(reader, request, signal);
  const from = request.range?.from ?? horizon?.oldestEventAt ?? STORE_START;
  const to = request.range?.to ?? STORE_END;
  const range = { from: bound(from), to: bound(to) };

  const events: AuditEvent[] = [];
  const ids = new Set<string>();
  const reads: ReadCoverage[] = [];
  const unavailable = new Set<string>();
  const asked = new Set<string>();
  const keep = (event: AuditEvent) => {
    // The same id again is kept: createEvidence reports it when the contents differ.
    events.push(event);
    ids.add(event.id);
  };

  async function read(selector: ReadSelector) {
    const key = JSON.stringify(selector);
    if (asked.has(key)) return;
    asked.add(key);
    const window = selector.kind === 'event' ? null : range;
    const report = (reason?: string) =>
      reads.push({ selector, range: window, readAt: new Date().toISOString(), complete: reason === undefined, ...(reason ? { reason } : {}) });
    if (reads.length >= maxReads) return void report('read_limit');
    try {
      if (selector.kind === 'event') {
        const detail = await readAuditEvent(reader, selector.eventId, signal);
        // With a project key, detail can answer with another tenant's event or ancestors.
        if (detail === null || !inScope(detail.event, scope)) unavailable.add(selector.eventId);
        else for (const event of [...detail.parents, detail.event]) if (inScope(event, scope)) keep(event);
      } else {
        const { target, q } = trailFor(selector, scope);
        for await (const event of iterateAuditTrail(
          reader,
          { ...(target ? { target } : {}), q, tenant: scope.tenant, range, order: 'asc' },
          signal,
        )) {
          if (ids.size >= maxEvents && !ids.has(event.id)) return void report('event_limit');
          keep(event);
        }
      }
      report();
    } catch (error) {
      signal?.throwIfAborted();
      report(error instanceof LogbirdError ? error.code : error instanceof Error ? error.name : 'failed');
    }
  }

  for (const record of request.records ?? []) await read({ kind: 'record', record });
  for (const operationId of request.operations ?? []) await read({ kind: 'operation', operationId });
  for (const eventId of request.events ?? []) await read({ kind: 'event', eventId });

  const parentsAsked = new Set<string>();
  for (let round = 0; round < rounds; round++) {
    const found = [...new Map(events.map((event) => [event.id, event])).values()];
    const before = asked.size;
    for (const event of found) if (event.context.operationId) await read({ kind: 'operation', operationId: event.context.operationId });
    for (const event of found) {
      const parentId = event.context.parentEventId;
      if (parentId && !ids.has(parentId)) await read({ kind: 'event', eventId: parentId });
    }
    for (const parentIds of batches([...ids].filter((id) => !parentsAsked.has(id)))) {
      for (const id of parentIds) parentsAsked.add(id);
      await read({ kind: 'children', parentIds });
    }
    if (asked.size === before) break;
  }
  return { scope, events, reads, horizon, unavailable: [...unavailable] };
}

/** A text without a time zone is refused rather than read in this machine's zone. */
const bound = (value: RangeBound) => new Date(typeof value === 'string' ? instant(value) : value).toISOString();

async function readHorizon(reader: ReadOptions, request: CollectRequest, signal?: AbortSignal): Promise<HistoryHorizon | null> {
  try {
    return await readHistoryHorizon(reader, signal);
  } catch (error) {
    signal?.throwIfAborted();
    // Without a horizon only the caller can say where the history starts.
    if (request.range?.from === undefined) throw error;
    return null;
  }
}

const inScope = (event: AuditEvent, scope: Scope) => event.tenant?.id === scope.tenant && event.environment === scope.environment;

function trailFor(selector: Exclude<ReadSelector, { kind: 'event' }>, scope: Scope): { q: string; target?: RecordRef } {
  const environment = `env:${quoteQueryValue(scope.environment)}`;
  if (selector.kind === 'record') return { q: environment, target: selector.record };
  if (selector.kind === 'operation') return { q: `${environment} AND operation:${quoteQueryValue(selector.operationId)}` };
  return { q: `${environment} AND parent:(${selector.parentIds.map(quoteQueryValue).join(' OR ')})` };
}

function batches(ids: readonly string[]): string[][] {
  const result: string[][] = [];
  let bytes = 0;
  for (const id of ids) {
    const size = new TextEncoder().encode(quoteQueryValue(id)).length + 4;
    const last = result.at(-1);
    if (last && last.length < PARENTS_PER_READ && bytes + size <= PARENT_BYTES_PER_READ) {
      last.push(id);
      bytes += size;
    } else {
      result.push([id]);
      bytes = size;
    }
  }
  return result;
}
