import { recordsSent } from '../changes';
import type { AuditEvent } from '../client';
import { changeList } from './changes';
import { actionLabel, type Context, type HistoryView, masks, partyName, recordTypeLabel, summaryOf } from './context';
import { button, h, recorded } from './elements';

const CHANGES_SHOWN = 10;

/** Only a result other than success needs words in a list. */
export function outcomeText(context: Context, outcome: string): HTMLElement {
  return h('span', { class: 'outcome', 'data-outcome': outcome }, context.t.outcomes[outcome] ?? recorded(outcome));
}

/** Every recorded part of an event the reader may see, one label each. `within` is the view it is shown in. */
export function eventDetails(context: Context, event: AuditEvent, within: HistoryView): HTMLElement {
  const { t, number, options } = context;
  const scope = options().client.scope();
  const fields = h('dl', { class: 'fields' });
  const add = (label: string, ...content: (Node | string)[]) => fields.append(h('div', {}, h('dt', {}, label), h('dd', {}, ...content)));
  const link = (text: string, view: HistoryView, className = 'link') => {
    const element = button('', () => context.navigate(view, element), className);
    element.append(recorded(text));
    return element;
  };
  const { actor, impersonator, executor } = event;
  const summary = summaryOf(context, event);

  const actorName = partyName(context, actor);
  add(
    t.who,
    actor?.id && !(within.kind === 'actor' && within.actorId === actor.id)
      ? link(actorName, { kind: 'actor', actorId: actor.id, name: actorName }, 'link person')
      : recorded(actorName),
  );
  if (actor?.email && actor.email !== actorName) add(t.email, masks(scope, 'actor_email') ? t.hidden : recorded(actor.email));
  if (impersonator) add(t.impersonatedBy, recorded(partyName(context, impersonator)));
  if (executor && (executor.name || executor.id)) add(t.runBy, recorded(executor.name || executor.id));
  add(
    t.time,
    h('time', { datetime: event.timestamp }, context.fullTime(event.timestamp)),
    ...('logbird.occurredAt.rejected' in event.attributes ? [h('p', { class: 'note' }, t.receivedTime)] : []),
  );
  const action = actionLabel(context, event.action);
  if (action !== summary) add(t.action, recorded(action));
  if (event.description && event.description !== summary) add(t.description, recorded(event.description));
  add(t.result, t.outcomes[event.outcome] ?? recorded(event.outcome));
  if (event.targets.length) {
    const sent = recordsSent(event);
    add(
      t.records,
      h(
        'ul',
        { class: 'records' },
        ...event.targets.map((record) => {
          const name = record.name || record.id;
          const here = within.kind === 'record' && within.record.type === record.type && within.record.id === record.id;
          return h(
            'li',
            {},
            here || !record.id ? recorded(name || t.notRecorded) : link(name, { kind: 'record', record }),
            h('span', { class: 'meta' }, recorded(recordTypeLabel(context, record.type))),
          );
        }),
      ),
      ...(sent === null ? [] : [h('p', { class: 'note' }, t.recordsCut(number(event.targets.length), number(sent)))]),
    );
  }
  if (event.changes.length) add(t.changes, changeList(context, event, CHANGES_SHOWN));
  if (masks(scope, 'ip')) add(t.ip, t.hidden);
  else if (event.context.ip) add(t.ip, recorded(event.context.ip));
  if (masks(scope, 'user_agent')) add(t.browser, t.hidden);
  else if (event.context.userAgent) {
    const { browser, os } = event.context.client ?? {};
    add(t.browser, recorded([browser?.name, os?.name].filter(Boolean).join(', ') || event.context.userAgent));
  }

  const { operationId, parentEventId } = event.context;
  const links = h('div', { class: 'links' });
  if (parentEventId && parentEventId !== event.id) {
    const cause = button(t.showCause, () => context.navigate({ kind: 'event', eventId: parentEventId }, cause));
    links.append(cause);
  }
  if (operationId && within.kind !== 'operation') {
    const related = button(t.showRelated, () => context.navigate({ kind: 'operation', operationId }, related));
    links.append(related);
  }
  return h('div', { class: 'details' }, fields, links.childElementCount > 0 && links);
}
