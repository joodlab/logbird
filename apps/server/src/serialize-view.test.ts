import { expect, it } from 'vitest';
import { serializeView } from './serialize';

it('preserves a marked legacy view query and leaves new queries and literal text alone', () => {
  const q = String.raw`-geo.city:London OR (_exists_:"cl\ient.browser.name" action:"geo.city:London" attr.geo.city:London)`;
  const row = {
    id: 'qa-view',
    projectId: 'qa-project',
    name: 'QA view',
    description: null,
    createdBy: null,
    createdById: null,
    createdAt: new Date(0),
  };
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
