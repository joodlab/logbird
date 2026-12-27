'use client';
import { type CSSProperties, type ReactElement, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { ViewerClient } from './client';
import { type HistoryOptions, type MountedHistory, mountHistory } from './dom';
import { createEvent, createHistory, type EventReader, type EventState, type History, type HistorySource, type HistoryState } from './history';

export interface LogbirdHistoryProps extends HistoryOptions {
  className?: string;
  style?: CSSProperties;
}

/** The complete history view. Create `client` once per signed-in scope, outside rendering or in `useMemo`. */
export function LogbirdHistory({ className, style, ...options }: LogbirdHistoryProps): ReactElement {
  const container = useRef<HTMLDivElement>(null);
  const mounted = useRef<MountedHistory>(null);
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
    mounted.current?.update(options);
  });
  useEffect(() => {
    if (!container.current) return;
    const history = mountHistory(container.current, latest.current);
    mounted.current = history;
    return () => {
      mounted.current = null;
      history.destroy();
    };
  }, []);
  return <div className={className} ref={container} style={style} />;
}

/** History state for your own markup. A changed client or source starts a new history. */
export function useHistory(client: ViewerClient, source: HistorySource, pageSize?: number): HistoryState & Omit<History, 'getState' | 'subscribe'> {
  const key = JSON.stringify(source);
  const history = useMemo(() => createHistory(client, JSON.parse(key) as HistorySource, { pageSize }), [client, key, pageSize]);
  const state = useSyncExternalStore(history.subscribe, history.getState, history.getState);
  return { ...state, loadMore: history.loadMore, refresh: history.refresh, retry: history.retry };
}

/** One event for your own markup. */
export function useEvent(client: ViewerClient, eventId: string): EventState & Pick<EventReader, 'refresh'> {
  const reader = useMemo(() => createEvent(client, eventId), [client, eventId]);
  const state = useSyncExternalStore(reader.subscribe, reader.getState, reader.getState);
  return { ...state, refresh: reader.refresh };
}
