import { expect, it } from 'vitest';
import { coreFieldScan, OCCURRED_AT_SUPPLIED } from './fields';
import { columns } from './query';

it('scans each reported column once and shares it between a key and its aliases', () => {
  const { select, keys } = coreFieldScan();
  const slot = (key: string) => keys.find((k) => k.key === key)?.slot;
  // Aliases read the same aggregates instead of scanning the column again (#336).
  expect(slot('actor')).toBe(slot('actor.id'));
  expect(slot('actor')).not.toBe(slot('actor.type'));
  expect(select.match(/countIf\(toString\(actor_id\)!=''\)/g)).toHaveLength(1);
  // Every slot a key points at is selected exactly once.
  const slots = new Set(keys.flatMap((k) => (k.slot === null ? [] : [k.slot])));
  for (const s of slots) for (const prefix of ['n', 'd', 's', 'l']) expect(select.match(new RegExp(` ${prefix}${s}(,|$)`, 'g'))).toHaveLength(1);
});

it('reports the same keys as before, in the same order', () => {
  const keys = coreFieldScan().keys.map((k) => k.key);
  expect(keys).toEqual(
    Object.keys(columns).filter(
      (key) =>
        !['env', 'impersonator.name', 'impersonator.id', 'target.type', 'target.name', 'changes.field', 'changes.before', 'changes.after'].includes(
          key,
        ),
    ),
  );
  expect(keys).toEqual(expect.arrayContaining(['target', 'operation', 'request', 'tenant', 'occurredAt', 'timestamp', 'environment']));
});

it('counts target by non-empty ids, and leaves occurredAt to the payload measure', () => {
  const { select, keys } = coreFieldScan();
  const target = keys.find((k) => k.key === 'target')?.slot;
  expect(select).toContain(`countIf(notEmpty(arrayFilter(x -> x!='', target_ids))) n${target}`);
  // The stored time always has a value, so its column says nothing about what the event sent (#380).
  expect(keys.find((k) => k.key === 'occurredAt')?.slot).toBeNull();
  expect(keys.find((k) => k.key === 'timestamp')?.slot).toEqual(expect.any(Number));
  expect(OCCURRED_AT_SUPPLIED).toContain("JSONExtractRaw(payload,'occurredAt')");
  expect(OCCURRED_AT_SUPPLIED).toContain("NOT mapContains(attributes,'logbird.occurredAt.rejected')");
});
