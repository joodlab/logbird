import { expect, it } from 'vitest';
import { affectedRecords, traceCause } from './cause';
import { booking, change, day, evidenceOf, recordRead } from './fixtures';

const rate = { type: 'rate', id: 'rate_1' };
const guest = { type: 'guest', id: 'gst_1' };
const ids = (refs: readonly { kind: string; eventId?: string }[]) => refs.map((ref) => ref.eventId);
const children = (...parentIds: string[]) => recordRead(booking, { selector: { kind: 'children', parentIds } });

// `root` is recorded after the events it caused, and `peer` shares the operation without stating a cause.
const events = [
  {
    id: 'root',
    at: day(3),
    operation: 'op',
    targets: [rate],
    changes: [change('price', 180, 18)],
    fact: { record: rate, version: '2', previousVersion: '1' },
  },
  { id: 'child', at: day(2), parent: 'root', operation: 'op', changes: [change('total', 540, 54)], fact: { version: '2', previousVersion: '1' } },
  { id: 'grandchild', at: day(2), parent: 'child', targets: [booking, guest] },
  { id: 'denied', at: day(4), parent: 'child', outcome: 'denied', changes: [change('total', 54, 0)], fact: { settlement: 'not_committed' as const } },
  { id: 'peer', at: day(2), operation: 'op', targets: [guest] },
];

it('follows stated parents only, in both directions, whatever the timestamps say', () => {
  const evidence = evidenceOf(events, { reads: [children('root', 'child')] });
  const chain = traceCause(evidence, 'child');
  expect(ids(chain.causes)).toEqual(['root']);
  expect(chain.end).toEqual({ kind: 'no_parent_stated', eventId: 'root' });
  expect(traceCause(evidence, 'root').effects.map((effect) => [ids([effect.event])[0], effect.causedBy, effect.depth])).toEqual([
    ['child', 'root', 1],
    ['grandchild', 'child', 2],
    ['denied', 'child', 2],
  ]);
  expect(chain.effectsNotRead).toEqual(['grandchild', 'denied']);
});

it('tells a parent it could not read from one it did not try, and stops at a cycle', () => {
  const orphan = [{ id: 'a', parent: 'gone' }];
  expect(traceCause(evidenceOf(orphan), 'a').end).toEqual({ kind: 'parent_not_read', eventId: 'gone' });
  expect(traceCause(evidenceOf(orphan, { unavailable: ['gone'] }), 'a').end).toEqual({ kind: 'parent_unavailable', eventId: 'gone' });
  const loop = evidenceOf([
    { id: 'a', parent: 'b' },
    { id: 'b', parent: 'a' },
  ]);
  expect(traceCause(loop, 'a')).toMatchObject({ end: { kind: 'cycle', eventId: 'a' }, effects: [{ causedBy: 'a', depth: 1 }] });
});

it('lists affected records with how each is related and what is stated about it', () => {
  const impact = affectedRecords(evidenceOf(events), 'root');
  expect(impact.operationRead).toBe(false);
  expect(impact.records.map(({ record, links }) => [record.id, links.map((link) => `${link.relation} ${link.effect}`)])).toEqual([
    ['rate_1', ['itself committed']],
    ['bkg_1', ['caused committed', 'caused named', 'caused not_committed']],
    ['gst_1', ['caused named', 'same_operation named']],
  ]);
});
