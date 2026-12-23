import { quoteQueryValue } from '@logbird/contracts/record-selector';
import {
  type AuditEvent,
  type HistoryHorizon,
  isTrailQueryError,
  type RangeBound,
  type SearchResponse,
  SERVER_DEFAULT_RANGE,
  snapshotSearchQuery,
  trailQuery,
} from '@logbird/sdk/read';
import { type ViewerClient, ViewerError, type ViewerEventDetail, type ViewerSearch } from './client';

/** The last days before now, fixed bounds, or everything the token can read. */
export type Period = { days: number } | { from: RangeBound; to?: RangeBound } | 'all';
export interface HistoryFilters {
  /** A Logbird query that narrows the history further. */
  q?: string;
  outcome?: string;
  /** Actions to keep: exact names, or prefixes ending in `*` such as `article.*`. */
  actions?: readonly string[];
  period?: Period;
}
/** What a history shows. `name` is only used for headings; records and people are always selected by id. */
export type HistorySource = HistoryFilters &
  (
    | { kind: 'activity' }
    | { kind: 'record'; record: { type: string; id: string; name?: string } }
    | { kind: 'actor'; actorId: string; name?: string }
    | { kind: 'operation'; operationId: string }
  );

export interface Store<T> {
  getState(): T;
  /** Reading starts with the first subscriber and stops with the last one. */
  subscribe(listener: () => void): () => void;
}
export interface HistoryState {
  status: 'loading' | 'ready' | 'error';
  loadingMore: boolean;
  events: readonly AuditEvent[];
  /** Matching events in the whole window. A lower bound unless `totalExact`. */
  total: number;
  totalExact: boolean;
  /** True until the last page has been read. */
  hasMore: boolean;
  /** The window Logbird applied, the same for every page: `from` inclusive, `to` exclusive. */
  range: { from: string; to: string } | null;
  /** How far back the token can read. Only known when the period is `all`. */
  horizon: HistoryHorizon | null;
  error: ViewerError | null;
}
export interface History extends Store<HistoryState> {
  loadMore(): Promise<void>;
  /** Reads again from the first page. The current events stay until the new ones arrive. */
  refresh(): Promise<void>;
  /** Repeats the read that failed. */
  retry(): Promise<void>;
}

const DAY_MS = 86_400_000;
/** The end of the searchable range: an event can be dated up to a day after Logbird received it. */
const SEARCH_END = '2299-12-31T23:59:59.999Z';
const COUNT_CAP = 10_001;
/** After these the reader may no longer have access, so nothing already loaded stays available. */
const ACCESS_LOST: readonly ViewerError['code'][] = ['token_invalid', 'scope_changed', 'unauthorized', 'forbidden'];

function toViewerError(error: unknown): ViewerError {
  if (error instanceof ViewerError) return error;
  return new ViewerError(isTrailQueryError(error) ? 'query_invalid' : 'unavailable', { cause: error });
}

/** The query for a source. Throws rather than ever reading wider than the source says. */
export function historyQuery(source: HistorySource): string | undefined {
  const terms: string[] = [];
  const q = source.q?.trim() ? source.q : undefined;
  if (source.kind === 'record' || source.kind === 'actor' || q !== undefined) {
    const selected = trailQuery({
      ...(source.kind === 'record' ? { target: { type: source.record.type, id: source.record.id } } : {}),
      ...(source.kind === 'actor' ? { actor: source.actorId } : {}),
      q,
      range: SERVER_DEFAULT_RANGE,
    });
    terms.push(selected.q as string);
  }
  if (source.kind === 'operation') {
    if (!source.operationId.trim()) throw new ViewerError('query_invalid');
    terms.push(`operation:${quoteQueryValue(source.operationId)}`);
  }
  if (source.outcome !== undefined) terms.push(`outcome:${quoteQueryValue(source.outcome)}`);
  if (source.actions !== undefined) {
    if (!source.actions.length || !source.actions.every((action) => /^\w[\w.-]*\*?$/.test(action))) throw new ViewerError('query_invalid');
    terms.push(`action:(${source.actions.join(' OR ')})`);
  }
  return terms.length ? terms.join(' AND ') : undefined;
}

function createStore<T>(initial: T, start: () => void, stop: () => void) {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    set(next: Partial<T>) {
      state = { ...state, ...next };
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener: () => void) {
      // A new function each time, so subscribing the same listener twice counts twice.
      const own = () => listener();
      listeners.add(own);
      if (listeners.size === 1) start();
      return () => {
        if (listeners.delete(own) && !listeners.size) stop();
      };
    },
  };
}

/**
 * A paged history. Every page is read with the window of the first one, so a page never skips or repeats events because
 * time passed, and a page that states another window, an event outside it or a used cursor fails the read.
 */
export function createHistory(client: ViewerClient, source: HistorySource, { pageSize = 25 }: { pageSize?: number } = {}): History {
  const store = createStore<HistoryState>(
    { status: 'loading', loadingMore: false, events: [], total: 0, totalExact: true, hasMore: false, range: null, horizon: null, error: null },
    () => {
      if (store.getState().status === 'loading') void first();
    },
    () => {
      running?.abort();
      running = undefined;
      if (store.getState().loadingMore) store.set({ loadingMore: false });
    },
  );
  let running: AbortController | undefined;
  /** The query of the pages after the first: its window is the one the first page stated. */
  let next: ViewerSearch | undefined;
  let usedCursors = new Set<string>();

  async function run(read: (signal: AbortSignal) => Promise<void>): Promise<void> {
    running?.abort();
    const mine = new AbortController();
    running = mine;
    try {
      await read(mine.signal);
    } catch (cause) {
      if (mine.signal.aborted) return;
      const error = toViewerError(cause);
      const lost = ACCESS_LOST.includes(error.code);
      if (lost) next = undefined;
      store.set({
        status: 'error',
        loadingMore: false,
        error,
        ...(lost ? { events: [], total: 0, hasMore: false, range: null, horizon: null } : {}),
      });
    } finally {
      if (running === mine) running = undefined;
    }
  }

  function publish(page: SearchResponse, query: ViewerSearch, before: readonly AuditEvent[], horizon: HistoryHorizon | null) {
    const range = page.range;
    if (!range || (query.cursor !== undefined && (range.from !== query.from || range.to !== query.to))) throw new ViewerError('response_invalid');
    if (page.data.some((event) => event.timestamp < range.from || event.timestamp >= range.to)) throw new ViewerError('response_invalid');
    const cursor = page.nextCursor;
    if (cursor !== null && usedCursors.has(cursor)) throw new ViewerError('response_invalid');
    if (cursor !== null) usedCursors.add(cursor);
    // Older data can hold one id at two positions: it is listed once.
    const events = [...new Map([...before, ...page.data].map((event) => [event.id, event])).values()];
    next = cursor === null ? undefined : { ...query, from: range.from, to: range.to, cursor };
    // The last page settles the count; before it, a count that the loaded events already pass is only a lower bound.
    const passed = cursor !== null && page.total <= events.length;
    store.set({
      status: 'ready',
      loadingMore: false,
      events,
      total: cursor === null ? events.length : Math.max(page.total, events.length + 1),
      totalExact: cursor === null || (!passed && (page.totalExact ?? page.total < COUNT_CAP)),
      hasMore: cursor !== null,
      range: { from: range.from, to: range.to },
      horizon,
      error: null,
    });
  }

  const first = () => {
    store.set({ status: 'loading', loadingMore: false, error: null });
    return run(async (signal) => {
      const q = historyQuery(source);
      const period = source.period ?? (source.kind === 'activity' ? { days: 30 } : 'all');
      let horizon: HistoryHorizon | null = null;
      let bounds: { from: RangeBound; to?: RangeBound };
      if (period === 'all') {
        horizon = await client.horizon(signal);
        if (signal.aborted) return;
        if (horizon.oldestEventAt === null) {
          next = undefined;
          store.set({ status: 'ready', events: [], total: 0, totalExact: true, hasMore: false, range: null, horizon });
          return;
        }
        bounds = { from: horizon.oldestEventAt, to: SEARCH_END };
      } else if ('days' in period) {
        if (!(period.days > 0)) throw new ViewerError('query_invalid');
        bounds = { from: Math.round(Date.now() - period.days * DAY_MS) };
      } else {
        // Without a start Logbird would read only the last 24 hours.
        if (period.from === undefined) throw new ViewerError('query_invalid');
        bounds = period;
      }
      const query: ViewerSearch = snapshotSearchQuery({ q, ...bounds, limit: pageSize, order: source.kind === 'operation' ? 'asc' : 'desc' });
      const page = await client.search(query, signal);
      if (signal.aborted) return;
      usedCursors = new Set();
      publish(page, query, [], horizon);
    });
  };
  const more = () => {
    const query = next;
    if (!query || running) return Promise.resolve();
    store.set({ status: 'ready', loadingMore: true, error: null });
    return run(async (signal) => {
      const page = await client.search(query, signal);
      if (signal.aborted) return;
      const { events, horizon } = store.getState();
      publish(page, query, events, horizon);
    });
  };
  let failedMore = false;
  return {
    getState: store.getState,
    subscribe: store.subscribe,
    refresh() {
      failedMore = false;
      return first();
    },
    loadMore() {
      failedMore = true;
      return more();
    },
    retry: () => (failedMore && next ? more() : first()),
  };
}

export interface EventState {
  status: 'loading' | 'ready' | 'error';
  /** Null when ready means the event is not available: unknown, no longer stored, or outside the token's scope. */
  detail: ViewerEventDetail | null;
  error: ViewerError | null;
}
export interface EventReader extends Store<EventState> {
  refresh(): Promise<void>;
}

/** One event with its changes and what caused it. */
export function createEvent(client: ViewerClient, eventId: string): EventReader {
  let running: AbortController | undefined;
  const store = createStore<EventState>(
    { status: 'loading', detail: null, error: null },
    () => {
      if (store.getState().status === 'loading') void refresh();
    },
    () => running?.abort(),
  );
  async function refresh() {
    running?.abort();
    const mine = new AbortController();
    running = mine;
    store.set({ status: 'loading', error: null });
    try {
      const detail = await client.event(eventId, mine.signal);
      if (!mine.signal.aborted) store.set({ status: 'ready', detail });
    } catch (cause) {
      if (!mine.signal.aborted) store.set({ status: 'error', detail: null, error: toViewerError(cause) });
    }
  }
  return { getState: store.getState, subscribe: store.subscribe, refresh };
}

/**
 * Events in the same millisecond are ordered by id, not by cause. This puts each one after the event that caused it when
 * both share a timestamp, and changes nothing else.
 */
export function causeFirst(events: readonly AuditEvent[]): AuditEvent[] {
  const ordered: AuditEvent[] = [];
  for (let start = 0; start < events.length;) {
    let end = start + 1;
    while (end < events.length && events[end]?.timestamp === events[start]?.timestamp) end++;
    const tied = new Map(events.slice(start, end).map((event) => [event.id, event]));
    const place = (event: AuditEvent) => {
      // Removed before its cause is placed, so a loop of causes ends.
      if (!tied.delete(event.id)) return;
      const cause = tied.get(event.context.parentEventId);
      if (cause) place(cause);
      ordered.push(event);
    };
    for (const event of events.slice(start, end)) place(event);
    start = end;
  }
  return ordered;
}
