import type { AuditEvent, ChangeValueKind } from '@logbird/contracts';

export type EventChange = AuditEvent['changes'][number];

/** What an SDK writes in place of a whole value it hides. */
export const REDACTED_CHANGE_VALUE = '[redacted]';
/** The partial masks the SDKs write, as `packages/investigation` reads them: `****1111`, `m***@***.com`, `***.***.***.7`. */
const MASKED = /\*{4}[A-Za-z0-9]{4}|\*{3}@\*{3}\.|(?:\*{3}\.){3}/;

/** Whether a side holds a redacted value or a part of one. What is left is not the value the field had. */
export const isHiddenValue = (text: string, kind?: ChangeValueKind) =>
  (kind === undefined || kind === 'string' || kind === 'json') && (text.includes(REDACTED_CHANGE_VALUE) || MASKED.test(text));
export const CHANGE_VALUE_WRAP = '[overflow-wrap:anywhere]';

export const changeFieldLabel = (field: string) => field || 'Unnamed field';

export function changeValueText(text: string, kind?: ChangeValueKind): string {
  if (text === REDACTED_CHANGE_VALUE) return 'value redacted';
  if (kind === 'absent') return 'not set';
  if (kind === 'null') return 'null';
  if (kind === 'string') return JSON.stringify(text);
  return text || '∅';
}

/** Keep whitespace visible in compact views while full values retain the stored text. */
export function changeValuePreview(text: string, kind?: ChangeValueKind): string {
  const value = changeValueText(text, kind);
  return kind === undefined ? value.replace(/\r\n|[\r\n\t]/g, (character) => (character === '\t' ? '⇥' : '↵')) : value;
}

export function middleTruncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const start = Math.floor(limit / 2);
  const end = limit - start - 1;
  return `${text.slice(0, start).replace(/[\uD800-\uDBFF]$/u, '')}…${text.slice(-end).replace(/^[\uDC00-\uDFFF]/u, '')}`;
}

export function changeDisplayParts(change: EventChange) {
  const present = (text: string, kind?: ChangeValueKind) => (kind === undefined ? text !== '' : kind !== 'absent');
  if (change.beforeKind === 'absent' && present(change.after, change.afterKind)) return { before: false, after: true };
  if (change.afterKind === 'absent' && present(change.before, change.beforeKind)) return { before: true, after: false };
  return { before: true, after: true };
}
