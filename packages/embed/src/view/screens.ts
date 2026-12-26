import type { AuditEvent, ViewerError } from '../client';
import { causeFirst, createEvent, createHistory, type History, type HistorySource, type HistoryState } from '../history';
import { changePreview } from './changes';
import { type Context, type HistoryOptions, type HistoryView, partyName, summaryOf } from './context';
import { eventDetails, outcomeText } from './details';
import { button, h, recorded, uniqueId } from './elements';

/** One view in the embed. It keeps its element, so going back restores what was open and loaded. */
export interface Screen {
  element: HTMLElement;
  heading: HTMLElement;
  destroy(): void;
}

const PERIODS = [1, 7, 30, 90];
const PREVIEW_CHANGES = 2;

function headingFor(context: Context, text: string): HTMLElement {
  const level = context.options().heading ?? 2;
  // Without a visible heading the name is still announced when a view opens.
  return level === false
    ? h('p', { class: 'heading visually-hidden', tabindex: -1 }, text)
    : h(`h${level}`, { class: 'heading', tabindex: -1 }, recorded(text));
}

function errorBox(context: Context, error: ViewerError, retry: () => void): HTMLElement {
  return h(
    'div',
    { class: 'error', role: 'alert' },
    h('p', {}, context.t.errors[error.code]),
    // A new scope needs a new client, so trying again cannot help.
    error.code !== 'scope_changed' && button(context.t.tryAgain, retry),
  );
}

const placeholders = () => Array.from({ length: 4 }, () => h('div', { class: 'placeholder', 'aria-hidden': 'true' }));

function eventRow(context: Context, event: AuditEvent, view: HistoryView, cause: AuditEvent | undefined): HTMLElement {
  const { t } = context;
  const detailsId = uniqueId();
  const details = h('div', { id: detailsId, hidden: true });
  const preview = view.kind === 'record' && event.changes.length > 0 && changePreview(context, event, PREVIEW_CHANGES);
  const summary = summaryOf(context, event);
  const actor = partyName(context, event.actor);
  // The whole row opens the event, so its text is phrasing content, as a button requires.
  const row = button(
    '',
    () => {
      const open = details.hidden;
      if (open && !details.childElementCount) details.append(eventDetails(context, event, view));
      details.hidden = !open;
      // The details hold every change, so the preview would repeat them.
      if (preview) preview.hidden = open;
      row.setAttribute('aria-expanded', String(open));
    },
    'row',
  );
  row.setAttribute('aria-expanded', 'false');
  row.setAttribute('aria-controls', detailsId);
  row.append(
    h('span', { class: 'summary' }, recorded(summary)),
    h(
      'span',
      { class: 'meta' },
      // A summary that already names the person does not repeat the name.
      !summary.includes(actor) && recorded(actor),
      event.impersonator && h('span', {}, `${t.impersonatedBy} `, recorded(partyName(context, event.impersonator))),
      h('time', { datetime: event.timestamp }, context.time(event.timestamp)),
      event.outcome !== 'success' && outcomeText(context, event.outcome),
    ),
  );
  return h(
    'li',
    { class: 'event' },
    row,
    cause && h('p', { class: 'cause' }, `${t.causedBy} `, recorded(summaryOf(context, cause))),
    preview,
    details,
  );
}

function listTitle(context: Context, view: HistorySource, first: AuditEvent | undefined): string {
  const { t } = context;
  if (view.kind === 'record') {
    const { type, id, name } = view.record;
    return t.recordHistory(name || first?.targets.find((target) => target.type === type && target.id === id)?.name || id);
  }
  if (view.kind === 'actor') return t.actorActivity(view.name || (first ? partyName(context, first.actor) : view.actorId));
  return view.kind === 'operation' ? t.operation : t.activity;
}

export function listScreen(context: Context, view: HistorySource): Screen {
  const { t, number, plural } = context;
  const { client, pageSize, categories } = context.options();
  const heading = headingFor(context, listTitle(context, view, undefined));
  const status = h('p', { class: 'status', role: 'status' });
  const list = h('ol', { class: 'events' });
  const body = h('div', {}, list);
  const foot = h('div', { class: 'stack' });
  let source = view;
  let history: History;
  let unsubscribe = () => {};
  let rows = new Map<string, HTMLElement>();
  /** The list on screen belongs to another filter until the new one has loaded. */
  let stale = false;

  const loadMore: HTMLButtonElement = button(t.loadMore, () => {
    if (!loadMore.hasAttribute('aria-disabled')) void history.loadMore();
  });

  function showRows(state: HistoryState) {
    const events = view.kind === 'operation' ? causeFirst(state.events) : state.events;
    const byId = new Map(events.map((event) => [event.id, event]));
    const kept = stale ? new Map<string, HTMLElement>() : rows;
    rows = new Map(
      events.map((event) => [
        event.id,
        kept.get(event.id) ?? eventRow(context, event, view, view.kind === 'operation' ? byId.get(event.context.parentEventId) : undefined),
      ]),
    );
    const wanted = [...rows.values()];
    // Appending leaves the rows already on screen, and the focus in them, untouched.
    const appended = !stale && [...list.children].every((row, index) => row === wanted[index]);
    if (appended) list.append(...wanted.slice(list.childElementCount));
    else list.replaceChildren(...wanted);
    stale = false;
  }

  function statusText(state: HistoryState): string {
    if (state.status === 'loading' || state.loadingMore) return t.loading;
    if (state.error) return '';
    if (!state.events.length)
      return view.kind === 'activity' && (source.period !== 'all' || source.outcome || source.actions) ? t.noMatches : t.noEvents;
    return state.hasMore
      ? t.shown(number(state.events.length), number(state.total), state.totalExact)
      : t.count(number(state.total), plural(state.total));
  }

  function render() {
    const state = history.getState();
    const loading = state.status === 'loading';
    const hadFocus = foot.contains((foot.getRootNode() as ShadowRoot).activeElement);
    const before = rows.size;
    if (loading && !state.events.length) {
      if (!rows.size) body.replaceChildren(...placeholders());
    } else {
      showRows(state);
      body.replaceChildren(list);
    }
    list.setAttribute('aria-busy', String(loading));
    const title = listTitle(context, view, state.events[0]);
    if (heading.textContent !== title) heading.replaceChildren(recorded(title));
    status.textContent = statusText(state);
    // Placeholders, the dimmed list and the "Load more" button already show a read in progress, and a complete list
    // needs no count beside it. These texts are still announced.
    status.classList.toggle('visually-hidden', loading || state.loadingMore || (state.events.length > 0 && !state.hasMore));

    const notes: (Node | string)[] = [];
    if (state.error) notes.push(errorBox(context, state.error, () => void history.retry()));
    if (state.hasMore && !state.error) {
      loadMore.textContent = state.loadingMore ? t.loading : t.loadMore;
      if (state.loadingMore || loading) loadMore.setAttribute('aria-disabled', 'true');
      else loadMore.removeAttribute('aria-disabled');
      notes.push(h('div', {}, loadMore));
    }
    if (state.status === 'ready' && !state.hasMore && state.horizon && view.kind !== 'operation')
      notes.push(h('p', { class: 'note' }, t.earlierUnavailable(number(state.horizon.retentionDays), plural(state.horizon.retentionDays))));
    if (state.events.length) notes.push(h('p', { class: 'note' }, t.timeZone(context.timeZone)));
    foot.replaceChildren(...notes);
    // Replacing these controls drops the focus in them. Keep it here, or move it to the first new event after the last page.
    if (hadFocus) (foot.querySelector('button') ?? [...rows.values()][before]?.querySelector<HTMLElement>('.row') ?? heading).focus();
  }

  function start(next: HistorySource) {
    unsubscribe();
    source = next;
    stale = rows.size > 0;
    history = createHistory(client, source, { pageSize });
    unsubscribe = history.subscribe(render);
    render();
  }

  const element = h('section', { class: 'screen' });
  const refresh = button(t.refresh, () => void history.refresh());
  element.append(h('div', { class: 'bar' }, heading, refresh));
  if (view.kind === 'activity') element.append(filters(context, view, categories, start));
  element.append(status, body, foot);
  start(view);
  return { element, heading, destroy: () => unsubscribe() };
}

function filters(
  context: Context,
  view: HistorySource,
  categories: HistoryOptions['categories'],
  apply: (source: HistorySource) => void,
): HTMLElement {
  const { t, number, plural } = context;
  const select = (label: string, choices: readonly string[], selected: number) => {
    const id = uniqueId();
    const control = h(
      'select',
      { id, change: () => update() },
      ...choices.map((choice, index) => h('option', { value: index, selected: index === selected }, choice)),
    );
    return { control, field: h('div', { class: 'filter' }, h('label', { for: id }, label), control) };
  };
  const box = h('div', { class: 'filters' });
  // Bounds chosen by the page are kept: only a period this filter can name is offered for change.
  const given = view.period ?? { days: 30 };
  const days = given !== 'all' && 'days' in given ? given.days : undefined;
  const named = given === 'all' || days !== undefined;
  const choices = days === undefined || PERIODS.includes(days) ? PERIODS : [...PERIODS, days].sort((a, b) => a - b);
  const period = select(
    t.period,
    [...choices.map((choice) => (choice === 1 ? t.lastHours(number(24)) : t.lastDays(number(choice), plural(choice)))), t.allAvailable],
    days === undefined ? choices.length : choices.indexOf(days),
  );
  const outcomes = Object.keys(t.outcomes);
  const result = select(t.result, [t.any, ...Object.values(t.outcomes)], 0);
  const category = select(t.category, [t.any, ...(categories ?? []).map((choice) => choice.label)], 0);
  if (named) box.append(period.field);
  if (categories?.length && !view.actions) box.append(category.field);
  if (!view.outcome) box.append(result.field);
  function update() {
    const chosenDays = choices[Number(period.control.value)];
    apply({
      ...view,
      period: named ? (chosenDays === undefined ? 'all' : { days: chosenDays }) : given,
      actions: view.actions ?? categories?.[Number(category.control.value) - 1]?.actions,
      outcome: view.outcome ?? outcomes[Number(result.control.value) - 1],
    });
  }
  return box;
}

/** One event: its summary, every detail, and what caused it. */
export function eventScreen(context: Context, view: Extract<HistoryView, { kind: 'event' }>): Screen {
  const { t } = context;
  const heading = headingFor(context, t.event);
  const status = h('p', { class: 'status', role: 'status' });
  const body = h('div', { class: 'stack' });
  const reader = createEvent(context.options().client, view.eventId);
  function render() {
    const { status: phase, detail, error } = reader.getState();
    status.textContent = phase === 'loading' ? t.loading : '';
    status.hidden = phase !== 'loading';
    if (phase === 'loading') body.replaceChildren(...placeholders());
    else if (error) body.replaceChildren(errorBox(context, error, () => void reader.refresh()));
    else if (detail) {
      const cause = detail.parents.at(-1);
      body.replaceChildren(
        h('p', { class: 'summary' }, recorded(summaryOf(context, detail.event))),
        ...(cause ? [h('p', { class: 'cause' }, `${t.causedBy} `, recorded(summaryOf(context, cause)))] : []),
        eventDetails(context, detail.event, view),
      );
    } else body.replaceChildren(h('p', {}, t.eventUnavailable));
  }
  const unsubscribe = reader.subscribe(render);
  render();
  return { element: h('section', { class: 'screen' }, heading, status, body), heading, destroy: unsubscribe };
}
