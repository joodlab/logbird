import {
  type SearchInput,
  type SearchQuery,
  type SearchResponse,
  type SearchSnapshot,
  searchKey,
  snapshotSearchQuery,
  type TrailQuery,
  trailQuery,
} from '@logbird/sdk/read';

export { SERVER_DEFAULT_RANGE } from '@logbird/sdk/read';

import { computed, defineComponent, type MaybeRefOrGetter, onScopeDispose, type PropType, type ShallowRef, shallowRef, toValue, watch } from 'vue';
export type AuditFetcher = (query: Partial<SearchQuery>, signal?: AbortSignal) => Promise<SearchResponse>;
/**
 * A string or number that changes whenever the fetcher's scope would: the signed-in user **and** the active tenant or
 * workspace, for example `JSON.stringify([user.id, workspace.id])`. When it changes, the shown rows, the cursor and any
 * read in flight are dropped and the trail reloads from page one.
 */
export type AuditSession = string | number;
export interface AuditTrailOptions extends TrailQuery {
  /** Pass a stable function (defined once): rows and cursor belong to the fetcher that produced them. */
  fetcher: AuditFetcher;
  /** Pass it when the fetcher's scope follows the signed-in session; see `AuditSession`. */
  session?: AuditSession | null;
}
/** One read the composable can run: a complete query and the fetcher it is sent to. Its cursor is ignored. */
export interface AuditTrailRequest {
  query: SearchInput;
  fetcher: AuditFetcher;
  session?: AuditSession | null;
}
/** Error conversion that cannot itself throw (a thrown null-prototype object has no toString). */
function asError(cause: unknown): Error {
  try {
    if (cause instanceof Error) return cause;
    return new Error(String(cause));
  } catch {
    return new Error('The audit trail could not be read.');
  }
}
function sessionKey(value: unknown): AuditSession | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) return value;
  throw new TypeError('useAuditTrail: `session` must be a string or a number.');
}
/** A request as read from the caller, each property once. */
type RawRequest = { query: unknown; fetcher: unknown; session: unknown };
/** A request after the boundary: the query is a frozen snapshot of primitives, and `key` is its canonical form. */
type Read = { key: string; query: SearchSnapshot; fetcher: AuditFetcher };
type State = Read | { error: Error };

function createTrail(source: () => RawRequest) {
  // Keep both public refs writable, but publish a page in one update even to synchronous watchers.
  const shown = shallowRef<Pick<SearchResponse, 'data' | 'nextCursor'>>({ data: [], nextCursor: null });
  const data: ShallowRef<SearchResponse['data'], SearchResponse['data']> = computed({
    get: () => shown.value.data,
    set: (data) => {
      shown.value = { ...shown.value, data };
    },
  });
  const nextCursor: ShallowRef<string | null, string | null> = computed({
    get: () => shown.value.nextCursor,
    set: (nextCursor) => {
      shown.value = { ...shown.value, nextCursor };
    },
  });
  const loading = shallowRef(false);
  const error = shallowRef<Error>();
  let generation = 0;
  let disposed = false;
  let controller: AbortController | undefined;
  /** The newest state a change queued for the next tick's read. */
  let pending: State | undefined;
  let scheduled = false;
  /** What the shown rows and cursor belong to; a different trail, session or fetcher never continues them. */
  let owner: { key: string; fetcher: AuditFetcher } | undefined;
  const snapshot = (): State => {
    try {
      const request = source();
      const fetcher = request.fetcher;
      if (typeof fetcher !== 'function') throw new TypeError('useAuditTrail: `fetcher` must be a function.');
      // The boundary: from here on only this snapshot is used. Page one never carries a cursor, not even the caller's.
      const { cursor: _cursor, ...query } = snapshotSearchQuery(request.query as SearchInput, 'useAuditTrail');
      const session = sessionKey(request.session);
      return { key: JSON.stringify([searchKey(query), session]), query: Object.freeze(query), fetcher: fetcher as AuditFetcher };
    } catch (cause) {
      return { error: asError(cause) };
    }
  };
  const clear = () => {
    // A synchronous consumer can switch trails as soon as the empty page is published.
    owner = undefined;
    shown.value = { data: [], nextCursor: null };
  };
  const owns = (state: State) => !('error' in state) && owner !== undefined && owner.key === state.key && owner.fetcher === state.fetcher;
  /** Nothing in flight may publish any more, and nothing on screen belongs to the current trail. */
  const invalidate = () => {
    const current = ++generation;
    const previous = controller;
    controller = undefined;
    clear();
    previous?.abort();
    return current;
  };
  async function run(state: State, append: boolean, current: number) {
    // Any explicit or queued run reads the current snapshot, so it supersedes older queued work.
    pending = undefined;
    const previous = controller;
    const mine = new AbortController();
    controller = mine;
    previous?.abort();
    // An abort listener may have started a newer run (or disposed the scope) synchronously: that wins.
    if (current !== generation || disposed) return;
    error.value = undefined;
    if (current !== generation) return;
    if ('error' in state) {
      // An incomplete trail (a tenant id not loaded yet) or failing options: an error, never a wider read (#263).
      clear();
      if (current === generation) error.value = state.error;
      if (current === generation) loading.value = false;
      return;
    }
    const cursor = append && owns(state) ? nextCursor.value : null;
    if (!cursor) clear();
    if (current !== generation) return;
    owner = { key: state.key, fetcher: state.fetcher };
    const query = cursor ? Object.freeze({ ...state.query, cursor }) : state.query;
    loading.value = true;
    // A synchronous consumer of `loading` may have changed the trail or disposed the scope: nothing is fetched then.
    if (current !== generation || disposed) return;
    try {
      // A plain call: the fetcher cannot read a different scope through `this`.
      const fetcher = state.fetcher;
      const page = await fetcher(query, mine.signal);
      if (current !== generation) return;
      const unique = new Map((cursor ? data.value : []).map((event) => [event.id, event]));
      for (const event of page.data) unique.set(event.id, event);
      const next = { data: [...unique.values()], nextCursor: page.nextCursor };
      if (current === generation) shown.value = next;
    } catch (cause) {
      if (current === generation) {
        // A failed or refused read leaves nothing of this trail on screen. Clearing can run a synchronous consumer
        // that switches trails; this read's error is then not shown under the new one.
        clear();
        if (current === generation) error.value = asError(cause);
      }
    } finally {
      if (current === generation) loading.value = false;
    }
  }
  /**
   * An explicit read. Reading the caller's options can itself change them (and queue a newer trail through the
   * watcher): a snapshot that a change overtook while it was being read stands down, and the newer queued run proceeds.
   */
  const explicitState = (): State | undefined => {
    const revision = generation;
    const state = snapshot();
    return revision === generation ? state : undefined;
  };
  // Overlapping calls share one promise. Only the winning generation (or disposal) settles it,
  // independently of any superseded transport that ignores cancellation.
  let completion = Promise.resolve();
  let finish: (() => void) | undefined;
  const settle = () => {
    finish?.();
    finish = undefined;
  };
  const start = (state: State, append: boolean): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (!finish) {
      completion = new Promise<void>((resolve) => {
        finish = resolve;
      });
    }
    const current = ++generation;
    void run(state, append, current).finally(() => {
      if (current === generation) settle();
    });
    return completion;
  };
  // A change while reading the options queued its run before this continuation.
  const afterQueued = () => Promise.resolve().then(() => completion);
  const refresh = () => {
    if (disposed) return Promise.resolve();
    const state = explicitState();
    return state ? start(state, false) : afterQueued();
  };
  const loadMore = () => {
    if (disposed) return Promise.resolve();
    const state = explicitState();
    if (!state) return afterQueued();
    // Nothing more to load for the trail on screen. A changed trail, session or fetcher (or an invalid one) always runs,
    // restarting at page one or showing the error.
    if (owns(state) && (!nextCursor.value || loading.value)) return Promise.resolve();
    return start(state, true);
  };
  onScopeDispose(() => {
    disposed = true;
    settle();
    generation++;
    controller?.abort();
  });
  // The watcher reads only what the snapshot reads (no deep traversal of the caller's options). It runs synchronously
  // on every change: a changed trail, session or fetcher invalidates at once (rows, cursor and the read in flight go
  // before any other code can see them), and the new read is batched to one request per tick.
  let first = true;
  watch(
    snapshot,
    (state) => {
      if (first) {
        first = false;
        void start(state, false);
        return;
      }
      if (disposed || owns(state)) return;
      const mine = invalidate();
      // invalidate() aborts the read in flight, and an abort listener may have changed the options again: the newer
      // callback has already queued its own state, so this older one must not overwrite it.
      if (mine !== generation || disposed) return;
      pending = state;
      // Setting loading can run a synchronous consumer that changes the options again: its callback queues its own
      // state, so this one stands down.
      loading.value = !('error' in state);
      if (mine !== generation || disposed || scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        const next = pending;
        if (next !== undefined) void start(next, false);
      });
    },
    { immediate: true, flush: 'sync' },
  );
  return { data, loading, error, nextCursor, refresh, loadMore };
}

/**
 * The composable's engine, for callers that build the query themselves: `source` returns the complete query and the
 * fetcher for it. It applies no selector checks of its own, exactly like calling the fetcher yourself; the Nuxt
 * integration uses it because its fixed read route decides the scope on the server. Use `useAuditTrail` otherwise.
 * The fetcher is called as a plain function (no `this`).
 */
export function useAuditTrailRequests(source: () => AuditTrailRequest) {
  return createTrail(() => {
    const request = source();
    return { query: request.query, fetcher: request.fetcher, session: request.session };
  });
}

/**
 * A record's, actor's or tenant's trail. The query is built by `trailQuery`, so it never reads wider than asked (#263).
 * The fetcher is called as a plain function (no `this`): pass a function, or a method bound once.
 */
export function useAuditTrail(options: MaybeRefOrGetter<AuditTrailOptions>) {
  return createTrail(() => {
    const input = toValue(options);
    return { query: trailQuery(input), fetcher: input.fetcher, session: input.session };
  });
}
export const AuditTimeline = defineComponent({
  name: 'AuditTimeline',
  props: { options: { type: Object as PropType<AuditTrailOptions>, required: true } },
  setup(props, { slots }) {
    const trail = useAuditTrail(() => props.options);
    return () => slots.default?.(trail);
  },
});
