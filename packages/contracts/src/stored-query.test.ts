import { expect, it } from 'vitest';
import {
  explicitAttributeQuery,
  isChangePairField,
  isEnrichmentQueryKey,
  parseQueryExpression,
  QUERY_BYTES,
  QueryError,
  storedWebhookFilter,
  usesChangePairs,
} from './index';

const explicit = (q: string) => explicitAttributeQuery(q, isChangePairField);

it.each([
  ['change.after:PUBLISHED', 'attr.change.after:PUBLISHED'],
  ['change.after:status:PUBLISHED', 'attr.change.after:status:PUBLISHED'],
  ['change.after:"a:b c"', 'attr.change.after:"a:b c"'],
  ['change.before:https://example.test/a:1*', 'attr.change.before:https://example.test/a:1*'],
  ['change.after:/v\\d+:x/', 'attr.change.after:/v\\d+:x/'],
  ['change.after:>=5 change.before:[1 TO 9}', 'attr.change.after:>=5 attr.change.before:[1 TO 9}'],
  ['-change.after:(a:b OR "c d" OR e*)', '-attr.change.after:(a:b OR "c d" OR e*)'],
  ['_exists_:change.after', '_exists_:attr.change.after'],
  ['NOT (_exists_:"change.before" OR (action:x change.after:*))', 'NOT (_exists_:"attr.change.before" OR (action:x attr.change.after:*))'],
  [String.raw`"chan\ge.after":a:b`, String.raw`"attr.chan\ge.after":a:b`],
])('spells out the attribute in %s', (stored, current) => {
  expect(explicit(stored)).toBe(current);
  expect(() => parseQueryExpression(current)).not.toThrow();
  expect(explicit(current)).toBe(current);
});

it.each([
  'attr.change.after:a:b attributes.change.before:x metadata.change.after:y:z',
  'action:"change.after:a:b" "change.after:a:b" /change.after:a/',
  'Change.After:a:b change.afterwards:x changes.after:PUBLISHED record:change.after:x',
  '',
])('leaves literals, explicit attributes and other fields alone in %s', (q) => expect(explicit(q)).toBe(q));

it('changes only the names asked for, so a query with both kinds takes both passes', () => {
  const q = '_exists_:geo.city -change.after:a:b attr.geo.city:x client.browser:y';
  const enriched = explicitAttributeQuery(q, isEnrichmentQueryKey);
  expect(enriched).toBe('_exists_:attr.geo.city -change.after:a:b attr.geo.city:x attr.client.browser:y');
  expect(explicit(enriched)).toBe('_exists_:attr.geo.city -attr.change.after:a:b attr.geo.city:x attr.client.browser:y');
});

it('refuses what the earlier grammar refused, and still parses a full-length query after the prefix', () => {
  expect(() => explicit('change.after:(a')).toThrow(QueryError);
  const head = 'change.after:';
  const full = explicit(head + 'x'.repeat(QUERY_BYTES - head.length));
  expect(() => parseQueryExpression(full)).not.toThrow();
  expect(() => parseQueryExpression(`${full}x`)).toThrow(/exceeds 4096 bytes/);
});

it('reads a stored webhook filter as pairs only for the exact text saved as pairs', () => {
  const filterQuery = 'change.after:status:PUBLISHED';
  expect(storedWebhookFilter({ filterQuery, changePairFilter: null })).toBe('attr.change.after:status:PUBLISHED');
  expect(storedWebhookFilter({ filterQuery, changePairFilter: filterQuery })).toBe(filterQuery);
  // An older server replaced the filter after a rollback: its text meant attributes.
  expect(storedWebhookFilter({ filterQuery: 'change.after:a:b', changePairFilter: filterQuery })).toBe('attr.change.after:a:b');
});

it('finds change pairs in terms only', () => {
  expect(usesChangePairs('action:x -(change.after:status:DRAFT)')).toBe(true);
  for (const q of ['attr.change.after:a:b', 'action:"change.after:a:b"', 'change.after:PUBLISHED OR (', ''])
    expect(usesChangePairs(q), q).toBe(false);
});
