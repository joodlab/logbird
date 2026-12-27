import { isRawJson, parseJsonExact } from '@logbird/contracts/json';
import type { ChangeValueKind } from '@logbird/sdk/read';

/** A field value with the JSON kind it was sent with. `text` keeps the stored digits and spelling. */
export type Value = { kind: 'not_set' } | { kind: 'null' } | { kind: 'string' | 'number' | 'boolean' | 'json'; text: string };

/** What one side of a stored change states. */
export type Side =
  | { stated: 'value'; value: Value }
  | { stated: 'hidden' }
  /** The producer left the side out, and has not said that this means "not set". */
  | { stated: 'nothing' }
  /** The event was stored without kinds, so its text is ambiguous. */
  | { stated: 'kind_unknown' };

/** The marker the SDKs write for redacted content. */
const REDACTED = '[redacted]';
/** The partial masks their detectors write: a card, phone or IBAN (`****1111`), an email (`m***@***.com`), an IPv4 address. */
const MASKED = /\*{4}[A-Za-z0-9]{4}|\*{3}@\*{3}\.|(?:\*{3}\.){3}/;
/** Whether an SDK redacted the text or a part of it. In an id or a version, a marker would pass for one that events share. */
export const isHidden = (text: string) => text.includes(REDACTED) || MASKED.test(text);
/** What the SDK's change builder writes where it could not copy content. */
const NOT_COPIED = /\[(?:Circular|Unreadable|Truncated(?: before| after)?)\]/;

/**
 * Redaction and copy limits also replace parts of a longer text or JSON value. What is left is not the value the field
 * had, so any marker inside makes the whole side hidden or not stated.
 */
export function readSide(text: string, kind: ChangeValueKind | undefined, omittedMeansNotSet: boolean, hiddenMarkers: readonly string[] = []): Side {
  if (kind === undefined || kind === 'string' || kind === 'json') {
    if (isHidden(text) || hiddenMarkers.some((marker) => marker && text.includes(marker))) return { stated: 'hidden' };
    if (NOT_COPIED.test(text)) return { stated: 'nothing' };
  }
  if (kind === undefined) return { stated: 'kind_unknown' };
  if (kind === 'absent') return omittedMeansNotSet ? { stated: 'value', value: { kind: 'not_set' } } : { stated: 'nothing' };
  return { stated: 'value', value: kind === 'null' ? { kind } : { kind, text } };
}

/** One text per JSON value, whatever the key order. A leading tag keeps an object's entries apart from an array. */
export const canonical = (value: unknown): string => JSON.stringify(tagged(value));
function tagged(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || isRawJson(value)) return value;
  if (Array.isArray(value)) return ['array', ...value.map(tagged)];
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return ['object', ...entries.map(([key, item]) => [key, tagged(item)])];
}
function jsonKey(text: string): string {
  try {
    return canonical(parseJsonExact(text));
  } catch {
    return `text:${text}`;
  }
}

export function sameValue(a: Value, b: Value): boolean {
  if (a.kind !== b.kind) return false;
  if (!('text' in a) || !('text' in b)) return true;
  return a.text === b.text || (a.kind === 'json' && jsonKey(a.text) === jsonKey(b.text));
}
