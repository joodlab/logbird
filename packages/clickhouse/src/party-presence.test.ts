import { expect, it } from 'vitest';
import { maskEvent } from './field-mask';
import { normalizeEvent } from './normalize';
import { toEvent } from './queries';

function read(input: Record<string, unknown>) {
  const r = normalizeEvent({ action: 'invoice.sent', ...input }, { projectId: 'p', receivedAt: new Date() });
  if (!r.ok) throw new Error(r.reason);
  return toEvent(r.row);
}

it('reads a party recorded by a name or an email alone as recorded, not as missing', () => {
  const event = read({ actor: { email: 'lina@example.test' }, executor: { name: 'Billing worker' } });
  expect(event.actor).toEqual({ id: '', type: '', name: '', email: 'lina@example.test' });
  expect(event.executor).toMatchObject({ id: '', type: '', name: 'Billing worker' });
  expect(read({ actor: { name: 'Lina Haddad' } }).actor).toMatchObject({ id: '', name: 'Lina Haddad' });
});

it('still reads a party with nothing recorded as absent', () => {
  const event = read({});
  expect(event.actor).toBeNull();
  expect(event.executor).toBeNull();
  // A job id or attempt alone does not say who performed it.
  expect(read({ executor: { jobId: 'job_1', attempt: 2 } }).executor).toBeNull();
});

it('reads a support agent sent with a name and no id as recorded, with an empty id (#409)', () => {
  expect(read({ impersonator: { name: 'Sam from support' } }).impersonator).toEqual({ id: '', name: 'Sam from support' });
  expect(read({ impersonator: { id: 'sup_1', name: 'Sam' } }).impersonator).toEqual({ id: 'sup_1', name: 'Sam' });
  expect(read({ impersonator: { id: 'sup_1' } }).impersonator).toEqual({ id: 'sup_1', name: '' });
  expect(read({}).impersonator).toBeNull();
});

it('masks a name-only support agent like any other: an address-carrying name becomes its pseudonym, the empty id stays (#409)', () => {
  const key = Buffer.alloc(32, 7);
  const named = maskEvent(read({ impersonator: { name: 'Sam from support' } }), ['actor_email'], key);
  expect(named.impersonator).toEqual({ id: '', name: 'Sam from support' });
  const address = maskEvent(read({ impersonator: { name: 'sam@example.test' } }), ['actor_email'], key);
  expect(address.impersonator?.id).toBe('');
  expect(address.impersonator?.name).toMatch(/^masked:[0-9a-f]{24}$/);
});
