import type { LogbirdHistoryProps } from '@logbird/embed/react';
import { demo } from '../content/demo';

type View = LogbirdHistoryProps['view'];

/** The demo's view as URL search parameters. No parameters is the sample booking's history. */
export interface DemoSearch {
  view?: 'activity' | 'record' | 'actor' | 'operation' | 'event';
  type?: string;
  id?: string;
}

declare module '@tanstack/react-router' {
  interface HistoryState {
    /** Set on a history entry the demo itself opened: the entry before it is another view of the demo. */
    fromDemo?: boolean;
  }
}

/** The two views the page offers as a start. */
export const DEMO_RECORD: DemoSearch = {};
export const DEMO_ACTIVITY: DemoSearch = { view: 'activity' };

/** A view opened from inside the history (an event, a person, an operation, another record), not one the page starts from. */
export const isNestedDemoSearch = (search: DemoSearch) => search.view !== undefined && search.view !== 'activity';

const KINDS = ['activity', 'record', 'actor', 'operation', 'event'] as const;
/** The router parses values as JSON, so an id of digits arrives as a number. */
const text = (value: unknown) => (typeof value === 'string' || typeof value === 'number' ? String(value) : undefined);

/** Keeps the parameters that name a view, and drops everything else. */
export function readDemoSearch(search: Record<string, unknown>): DemoSearch {
  const view = KINDS.find((kind) => kind === search.view);
  const id = text(search.id);
  const type = text(search.type);
  if (view === 'activity') return { view };
  if (view === 'record') return type && id ? { view, type, id } : {};
  return view && id ? { view, id } : {};
}

export function demoViewOf({ view, type, id }: DemoSearch): View {
  if (view === 'activity') return { kind: 'activity' };
  if (view === 'record' && type && id) return { kind: 'record', record: { type, id } };
  if (view === 'actor' && id) return { kind: 'actor', actorId: id };
  if (view === 'operation' && id) return { kind: 'operation', operationId: id };
  if (view === 'event' && id) return { kind: 'event', eventId: id };
  return { kind: 'record', record: demo.record };
}

export function demoSearchOf(view: View): DemoSearch {
  if (view.kind === 'activity') return { view: 'activity' };
  if (view.kind === 'actor') return { view: 'actor', id: view.actorId };
  if (view.kind === 'operation') return { view: 'operation', id: view.operationId };
  if (view.kind === 'event') return { view: 'event', id: view.eventId };
  const { type, id } = view.record;
  return type === demo.record.type && id === demo.record.id ? {} : { view: 'record', type, id };
}
