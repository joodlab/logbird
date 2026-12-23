import { expect, it } from 'vitest';
import { serializeView, storedViewState } from './serialize';

const row = {
  id: 'qa-view',
  projectId: 'qa-project',
  name: 'QA view',
  description: null,
  createdBy: null,
  createdById: null,
  createdAt: new Date(0),
};

it('preserves a marked legacy view query and leaves new queries and literal text alone', () => {
  const q = String.raw`-geo.city:London OR (_exists_:"cl\ient.browser.name" action:"geo.city:London" attr.geo.city:London)`;
  const legacy = serializeView({ ...row, state: { q, range: '7d', legacyEnrichmentQuery: true } });
  expect(legacy).toMatchObject({
    legacyQuery: q,
    state: {
      q: String.raw`-attr.geo.city:London OR (_exists_:"attr.cl\ient.browser.name" action:"geo.city:London" attr.geo.city:London)`,
      range: '7d',
    },
  });
  expect(serializeView({ ...row, state: { q } }).state.q).toBe(q);
  const literal = serializeView({ ...row, state: { q: 'description:"geo.city:"', legacyEnrichmentQuery: true } });
  expect(literal).not.toHaveProperty('legacyQuery');
});

it('keeps change.before and change.after as attributes in a view stored without the pair marker', () => {
  const q = 'change.after:status:PUBLISHED -change.before:DRAFT action:"change.after:a:b" attr.change.after:a:b';
  const current = 'attr.change.after:status:PUBLISHED -attr.change.before:DRAFT action:"change.after:a:b" attr.change.after:a:b';
  const legacy = serializeView({ ...row, state: { q, range: '7d' } });
  expect(legacy).toMatchObject({ legacyQuery: q, legacyQueries: [q], state: { q: current, range: '7d' } });
  // Saving what the console shows changes nothing further.
  expect(serializeView({ ...row, state: storedViewState(legacy.state) })).toEqual({ ...serializeView({ ...row, state: {} }), state: legacy.state });
  const sql = { lang: 'sql' as const, q: "attributes['change.after'] = 'a:b'" };
  expect(serializeView({ ...row, state: sql }).state).toEqual(sql);
  const broken = 'change.after:(a:b';
  expect(serializeView({ ...row, state: { q: broken } }).state.q).toBe(broken);
});

it('keeps the pairs of a view saved as pairs, and never returns the marker', () => {
  const state = { q: 'change.after:status:PUBLISHED', range: '24h' };
  expect(storedViewState(state)).toEqual({ ...state, changePairs: true });
  const saved = serializeView({ ...row, state: storedViewState(state) });
  expect(saved.state).toEqual(state);
  expect(saved).not.toHaveProperty('legacyQuery');
  for (const plain of [{}, { q: 'attr.change.after:x' }, { lang: 'sql' as const, q: "attributes['change.after:a'] = 'b'" }])
    expect(storedViewState(plain)).toBe(plain);
});

it('lists every spelling a link can carry when both upgrades apply to a view', () => {
  const q = 'geo.city:London OR change.after:a:b';
  expect(serializeView({ ...row, state: { q, legacyEnrichmentQuery: true } })).toMatchObject({
    legacyQuery: q,
    legacyQueries: [q, 'attr.geo.city:London OR change.after:a:b'],
    state: { q: 'attr.geo.city:London OR attr.change.after:a:b' },
  });
  // Without the enrichment mark, geo.city was saved as the enrichment field.
  expect(serializeView({ ...row, state: { q } }).state.q).toBe('geo.city:London OR attr.change.after:a:b');
});
