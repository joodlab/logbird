import { type Change, type ChangeDescription, type ChangeParts, type ChangeValue, changesSent, describeChange } from '../changes';
import type { AuditEvent } from '../client';
import { type Context, fieldLabel } from './context';
import { button, h, recorded } from './elements';

const LONG = 240;
const AROUND = 60;

/** Cuts between characters, never inside one. */
const firstOf = (text: string, length: number) => text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '');
const lastOf = (text: string, length: number) => text.slice(-length).replace(/^[\uDC00-\uDFFF]/, '');

/** The part that differs with a little text around it, so a long value never hides its change. */
function shorten({ start, changed, end }: ChangeParts): ChangeParts {
  return {
    start: start.length > AROUND ? `…${lastOf(start, AROUND)}` : start,
    changed: changed.length > LONG ? `${firstOf(changed, LONG)}…` : changed,
    end: end.length > AROUND ? `${firstOf(end, AROUND)}…` : end,
  };
}

function valueText(context: Context, value: ChangeValue, given: ChangeParts | undefined, side: string): HTMLElement {
  const { t } = context;
  if (value.state !== 'text') {
    const words = { hidden: t.hidden, not_set: t.notSet, null: t.nullValue, empty: t.emptyText, empty_or_not_set: t.emptyOrNotSet };
    return h('span', { class: 'word' }, words[value.state]);
  }
  const parts = given ?? { start: value.text, changed: '', end: '' };
  const write = (shown: ChangeParts) => [shown.start, shown.changed && h('mark', {}, shown.changed), shown.end].filter(Boolean) as (Node | string)[];
  const text = h('bdi', { class: `value ${side}` });
  const box = h('div', {}, text);
  if (value.text.length > LONG) {
    text.append(...write(given ? shorten(given) : { start: `${firstOf(value.text, LONG)}…`, changed: '', end: '' }));
    const full = button(
      t.showFullValue,
      () => {
        text.replaceChildren(...write(parts));
        full.remove();
        text.tabIndex = -1;
        text.focus();
      },
      'more',
    );
    box.append(h('div', {}, full));
  } else text.append(...write(parts));
  if (value.uncertain) box.append(h('p', { class: 'note' }, t.typeUnknown));
  return box;
}

function changeItem(context: Context, change: Change): HTMLElement {
  const { t } = context;
  const { type, before, after, parts }: ChangeDescription = describeChange(change);
  const side = (label: string, value: ChangeValue, part: ChangeParts | undefined, name: string) =>
    h('div', {}, h('dt', {}, label), h('dd', {}, valueText(context, value, part, name)));
  return h(
    'li',
    {},
    h('p', { class: 'field' }, recorded(fieldLabel(context, change.field) || t.notRecorded)),
    h(
      'dl',
      { class: type === 'changed' ? 'values both' : 'values' },
      type !== 'set' && side(type === 'removed' ? t.removed : t.before, before, parts?.before, 'was'),
      type !== 'removed' && side(type === 'set' ? t.setTo : t.after, after, parts?.after, 'now'),
    ),
  );
}

/** The first changes of an event in a list, and how many more its details hold. */
export function changePreview(context: Context, event: AuditEvent, limit: number): HTMLElement {
  const more = event.changes.length - limit;
  return h(
    'div',
    { class: 'preview stack' },
    h('ul', { class: 'changes' }, ...event.changes.slice(0, limit).map((change) => changeItem(context, change))),
    more > 0 && h('p', { class: 'note' }, context.t.moreChanges(context.number(more), context.plural(more))),
  );
}

/** The first `limit` changes of an event, and a button for the others. */
export function changeList(context: Context, event: AuditEvent, limit: number): HTMLElement {
  const { t, number } = context;
  const list = h('ul', { class: 'changes' }, ...event.changes.slice(0, limit).map((change) => changeItem(context, change)));
  const box = h('div', { class: 'stack' }, list);
  const sent = changesSent(event);
  const cut = sent !== null && h('p', { class: 'note' }, t.changesCut(number(event.changes.length), number(sent)));
  const rest = event.changes.slice(limit);
  if (rest.length) {
    const all = button(
      t.showAllChanges(number(event.changes.length)),
      () => {
        const added = rest.map((change) => changeItem(context, change));
        list.append(...added);
        if (cut) box.append(cut);
        all.remove();
        const first = added[0];
        if (first) {
          first.tabIndex = -1;
          first.focus();
        }
      },
      'more',
    );
    box.append(h('div', {}, all));
  } else if (cut) box.append(cut);
  return box;
}
