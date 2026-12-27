import type { AuditEvent, ChangeValueKind } from '@logbird/sdk/read';

export type Change = AuditEvent['changes'][number];
/** One side of a change, told apart by what was recorded rather than by how its text looks. */
export interface ChangeValue {
  state: 'text' | 'hidden' | 'not_set' | 'null' | 'empty' | 'empty_or_not_set';
  /** The text to show when `state` is `text`; text that reads like a number, boolean or null is quoted. */
  text: string;
  /** True when the text could be two different values and Logbird does not know which was sent. */
  uncertain: boolean;
}
/** Text split around the part that differs from the other side. */
export interface ChangeParts {
  start: string;
  changed: string;
  end: string;
}
export interface ChangeDescription {
  field: string;
  type: 'set' | 'removed' | 'changed';
  before: ChangeValue;
  after: ChangeValue;
  /** Present when both sides are text that share a start or an end. */
  parts?: { before: ChangeParts; after: ChangeParts };
}

const READS_AS_VALUE = /^(?:null|true|false|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;

export function describeValue(text: string, kind?: ChangeValueKind): ChangeValue {
  const value = (state: ChangeValue['state'], shown = '', uncertain = false): ChangeValue => ({ state, text: shown, uncertain });
  if (text === '[redacted]') return value('hidden');
  if (kind === 'absent') return value('not_set');
  if (kind === 'null') return value('null');
  if (kind === undefined) return text === '' ? value('empty_or_not_set') : value('text', text, READS_AS_VALUE.test(text));
  if (text === '') return value('empty');
  return value('text', kind === 'string' && READS_AS_VALUE.test(text) ? JSON.stringify(text) : text);
}

/** Splits on whitespace, so a highlighted part never starts inside a word (which would break Arabic letter shapes). */
function split(before: string, after: string): ChangeDescription['parts'] {
  const a = before.split(/(\s+)/);
  const b = after.split(/(\s+)/);
  const shortest = Math.min(a.length, b.length);
  let start = 0;
  while (start < shortest && a[start] === b[start]) start++;
  let end = 0;
  while (end < shortest - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  if (!start && !end) return undefined;
  const parts = (words: string[]): ChangeParts => ({
    start: words.slice(0, start).join(''),
    changed: words.slice(start, words.length - end).join(''),
    end: words.slice(words.length - end).join(''),
  });
  return { before: parts(a), after: parts(b) };
}

export function describeChange(change: Change): ChangeDescription {
  const before = describeValue(change.before, change.beforeKind);
  const after = describeValue(change.after, change.afterKind);
  const missing = (value: ChangeValue) => value.state === 'not_set' || value.state === 'empty_or_not_set';
  const type = before.state === 'not_set' && !missing(after) ? 'set' : after.state === 'not_set' && !missing(before) ? 'removed' : 'changed';
  const parts = before.state === 'text' && after.state === 'text' && before.text !== after.text ? split(before.text, after.text) : undefined;
  return { field: change.field, type, before, after, ...(parts ? { parts } : {}) };
}

/** How many changes the event was sent with, when Logbird stored fewer of them. */
export function changesSent(event: AuditEvent): number | null {
  return sentCount(event, 'logbird.truncated.changes', event.changes.length);
}
/** How many records the event was sent with, when Logbird stored fewer of them. */
export function recordsSent(event: AuditEvent): number | null {
  return sentCount(event, 'logbird.truncated.targets', event.targets.length);
}
function sentCount(event: AuditEvent, attribute: string, stored: number): number | null {
  const sent = Number(event.attributes[attribute]);
  return Number.isSafeInteger(sent) && sent > stored ? sent : null;
}
