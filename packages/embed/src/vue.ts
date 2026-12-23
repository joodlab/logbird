import {
  defineComponent,
  h,
  type MaybeRefOrGetter,
  onBeforeUnmount,
  onMounted,
  onScopeDispose,
  type PropType,
  type ShallowRef,
  shallowRef,
  toValue,
  watch,
} from 'vue';
import type { ViewerClient } from './client';
import { type HistoryOptions, type MountedHistory, mountHistory } from './dom';
import { layoutKey } from './view/context';
import {
  createEvent,
  createHistory,
  type EventReader,
  type EventState,
  type History,
  type HistorySource,
  type HistoryState,
  type Store,
} from './history';

/** The complete history view. Create `options.client` once per signed-in scope. */
export const LogbirdHistory = defineComponent({
  name: 'LogbirdHistory',
  props: { options: { type: Object as PropType<HistoryOptions>, required: true } },
  setup(props) {
    const container = shallowRef<HTMLElement>();
    let mounted: MountedHistory | undefined;
    onMounted(() => {
      if (container.value) mounted = mountHistory(container.value, props.options);
    });
    // Reading the options here makes a change inside a reactive object count as well.
    watch(
      () => [props.options, props.options.client, layoutKey(props.options)],
      () => mounted?.update(props.options),
    );
    onBeforeUnmount(() => mounted?.destroy());
    return () => h('div', { ref: container });
  },
});

function useStore<S extends Store<T>, T>(create: () => S, key: () => unknown[]): { state: ShallowRef<T>; store: () => S } {
  let store = create();
  const state = shallowRef(store.getState()) as ShallowRef<T>;
  let unsubscribe = () => {};
  const connect = () => {
    unsubscribe();
    const own = store;
    // A server render only needs the loading state.
    if (typeof window !== 'undefined')
      unsubscribe = own.subscribe(() => {
        state.value = own.getState();
      });
    state.value = own.getState();
  };
  connect();
  watch(
    key,
    () => {
      store = create();
      connect();
    },
    { flush: 'sync' },
  );
  onScopeDispose(() => unsubscribe());
  return { state, store: () => store };
}

/** History state for your own markup. A changed client or source starts a new history. */
export function useHistory(
  client: MaybeRefOrGetter<ViewerClient>,
  source: MaybeRefOrGetter<HistorySource>,
  pageSize?: number,
): { state: ShallowRef<HistoryState> } & Omit<History, 'getState' | 'subscribe'> {
  const { state, store } = useStore<History, HistoryState>(
    () => createHistory(toValue(client), toValue(source), { pageSize }),
    () => [toValue(client), JSON.stringify(toValue(source))],
  );
  return { state, loadMore: () => store().loadMore(), refresh: () => store().refresh(), retry: () => store().retry() };
}

/** One event for your own markup. */
export function useEvent(
  client: MaybeRefOrGetter<ViewerClient>,
  eventId: MaybeRefOrGetter<string>,
): { state: ShallowRef<EventState> } & Pick<EventReader, 'refresh'> {
  const { state, store } = useStore<EventReader, EventState>(
    () => createEvent(toValue(client), toValue(eventId)),
    () => [toValue(client), toValue(eventId)],
  );
  return { state, refresh: () => store().refresh() };
}
