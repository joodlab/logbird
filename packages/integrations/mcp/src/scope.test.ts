import type { ReadScope as ContractScope } from '@logbird/contracts';
import { SCOPE_MASKS } from '@logbird/contracts';
import { expect, expectTypeOf, it } from 'vitest';
import { MASKS, parseScope, type ReadScope } from './scope';

it('has the scope and the masks of the API contract', () => {
  expectTypeOf<ReadScope>().toEqualTypeOf<ContractScope>();
  expect([...MASKS].sort()).toEqual([...SCOPE_MASKS].sort());
});

it('applies every mask unless fewer are named', () => {
  expect(parseScope({ tenantId: 'hotel-palm' })).toEqual({ tenantId: 'hotel-palm', mask: ['ip', 'user_agent', 'actor_email'] });
  expect(parseScope({ tenantId: 'hotel-palm', mask: ['ip', 'ip'] }).mask).toEqual(['ip']);
  expect(parseScope({ tenantId: 'hotel-palm', mask: [] })).toEqual({ tenantId: 'hotel-palm' });
});

it.each<[string, unknown]>([
  ['nothing', undefined],
  ['no tenant', {}],
  ['an empty tenant', { tenantId: ' ' }],
  ['a misspelled limit', { tenantId: 't', actionPrefix: ['booking.'] }],
  ['half a target', { tenantId: 't', target: { type: 'room' } }],
  ['an unknown target key', { tenantId: 't', target: { type: 'room', id: '1', ids: [] } }],
  ['an empty prefix list', { tenantId: 't', actionPrefixes: [] }],
  ['an unknown mask', { tenantId: 't', mask: ['email'] }],
])('refuses a scope with %s', (_, value) => {
  expect(() => parseScope(value)).toThrow(TypeError);
});
