import { createHash } from 'node:crypto';
import { canonicalDecimal, isRawJson, parseJsonExact, rawJsonNumber } from '@logbird/contracts';
import { expect, it } from 'vitest';
import { canonicalFingerprint, eventFingerprint, legacyEventFingerprint, retryFingerprint } from './identity';
import { normalizeEvent, type StoredEventRow } from './normalize';

/** The recursive form identity used before #199, kept here as the reference every stored fingerprint was made with. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (isRawJson(value)) return rawJsonNumber(canonicalDecimal(value.rawJSON) ?? value.rawJSON);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, sorted(child)]),
    );
  return value;
}
const TIMESTAMP = '2026-11-07T12:00:00.000Z';
const reference = (input: unknown) =>
  `v1:${createHash('sha256')
    .update(JSON.stringify(sorted({ input, timestamp: TIMESTAMP })))
    .digest('hex')}`;

const sparse = [1, 2, 3];
delete sparse[1];
const shared = { b: [1, { z: null, a: 'x' }], a: 2 };
const CASES: [string, unknown][] = [
  ['primitives', [null, true, false, 0, -0, 1.5, 1e21, 1e-7, '', 'text']],
  ['a bare string', 'plain'],
  ['a bare number', 42],
  ['null', null],
  ['empty containers', { a: {}, b: [], c: [[]], d: [{}], e: { f: {} } }],
  ['strings that need escaping', { 'k"ey\n': 'q"uote\\   😀 \u0007', lone: '\ud800', '': 'empty key' }],
  [
    'array-index keys',
    { b: 1, 10: 'ten', 9: 'nine', '01': 'padded', 4294967294: 'last index', 4294967295: 'not an index', '-1': 'minus', '1.5': 'x', a: 2 },
  ],
  ['digit-led keys only', { '2a': 1, '1b': 2, '10c': 3 }],
  ['keys ordered by code unit, not locale', { é: 1, z: 2, Z: 3, a: 4, '😀': 5, '￿': 6, _: 7 }],
  ['a __proto__ key', JSON.parse('{"b":1,"__proto__":{"x":1},"a":2}')],
  ['non-finite numbers', { nan: Number.NaN, inf: Number.POSITIVE_INFINITY, list: [Number.NaN, Number.NEGATIVE_INFINITY] }],
  ['undefined, functions and symbols', { u: undefined, f: () => 1, s: Symbol('s'), keep: 1, list: [undefined, () => 1, Symbol('s'), 2] }],
  ['an object whose every property is omitted', { u: undefined, after: { only: undefined } }],
  ['a sparse array', { sparse }],
  ['dates, maps and boxed values', { d: new Date(0), m: new Map([[1, 2]]), n: new Number(3), s: new String('ab'), list: [new Date(0)] }],
  ['one object referenced twice', { first: shared, second: shared, list: [shared, shared] }],
  ['an own toJSON function', { a: 1, nested: { toJSON: () => ({ replaced: true }), b: 2 } }],
  ['a toJSON key that is data', { toJSON: 'text', a: { toJSON: { b: 1 } } }],
  [
    'numbers a double cannot hold',
    parseJsonExact('{"id":9007199254740993,"same":9007199254740993.0,"price":19.990000000000000001,"big":1e400,"list":[12345678901234567891,1]}'),
  ],
  [
    'a realistic event',
    {
      action: 'invoice.updated',
      occurredAt: '2026-11-07T11:59:00Z',
      actor: { type: 'user', id: 42, name: 'Lina Haddad' },
      targets: [{ type: 'invoice', id: 'inv_1' }],
      changes: [{ field: 'total', before: 10, after: 12.5 }],
      metadata: { plan: { tier: 'pro', seats: [1, 2, 3] }, flags: { beta: true, legacy: null } },
    },
  ],
];
it.each(CASES)('hashes %s exactly as the recursive form did', (_name, input) => {
  expect(canonicalFingerprint(input, TIMESTAMP)).toBe(reference(input));
});

it('fails as before on values JSON cannot write', () => {
  expect(() => canonicalFingerprint({ n: 1n }, TIMESTAMP)).toThrow(TypeError);
  expect(() => reference({ n: 1n })).toThrow(TypeError);
});

it('refuses a circular value instead of running forever', () => {
  const loop: Record<string, unknown> = { a: 1 };
  loop.self = { back: loop };
  expect(() => canonicalFingerprint(loop, TIMESTAMP)).toThrow('circular');
  const list: unknown[] = [];
  list.push([list]);
  expect(() => canonicalFingerprint(list, TIMESTAMP)).toThrow('circular');
});

it('still matches a legacy column fingerprint through the retry path', () => {
  const result = normalizeEvent(
    { id: 'legacy-1', action: 'legacy.event', actor: { id: 7 }, metadata: { b: 1, a: [2, { d: 1, c: 2 }] }, changes: [{ field: 'x', after: 1 }] },
    { projectId: 'fictional', receivedAt: new Date(TIMESTAMP), legacyColumns: true },
  );
  if (!result.ok) throw new Error(result.reason);
  const row = result.row as StoredEventRow;
  // legacyEventFingerprint hashes a frozen column subset: build the same subset through its own retry path.
  expect(retryFingerprint(JSON.parse(row.payload), 'fictional', new Date(TIMESTAMP), 'legacy-1', '')).toBe(legacyEventFingerprint(row));
  expect(legacyEventFingerprint(row)).toMatch(/^[a-f0-9]{64}$/);
});

const nestedArrays = (depth: number, leaf: string) => `${'['.repeat(depth)}${leaf}${']'.repeat(depth)}`;
const nestedObjects = (depth: number, leaf: string) => `${'{"b":1,"a":'.repeat(depth)}${leaf}${'}'.repeat(depth)}`;

it('matches the recursive form at a depth both can still reach', () => {
  for (const text of [nestedArrays(400, '1'), nestedObjects(400, '"x"'), nestedObjects(400, '9007199254740993.0')]) {
    const input = parseJsonExact(text);
    expect(canonicalFingerprint(input, TIMESTAMP)).toBe(reference(input));
  }
});

for (const depth of [20_000, 200_000]) {
  it.each([
    ['arrays', '1', '1'],
    ['objects', '"x"', '"x"'],
    ['exact numbers', '9007199254740993', '9007199254740993e0'],
  ])(`hashes %s at ${depth} levels without overflowing the stack (#199)`, (shape, leaf, canonicalLeaf) => {
    // Construct the expected bytes directly. Neither the recursive reference nor
    // Node 22's JSON.stringify can serialize a tree this deep.
    const arrays = shape === 'arrays';
    const text = arrays ? nestedArrays(depth, leaf) : nestedObjects(depth, leaf);
    const canonical = arrays ? text : '{"a":'.repeat(depth) + canonicalLeaf + ',"b":1}'.repeat(depth);
    const expected = createHash('sha256').update(`{"input":${canonical},"timestamp":"${TIMESTAMP}"}`).digest('hex');
    expect(canonicalFingerprint(parseJsonExact(text), TIMESTAMP)).toBe(`v1:${expected}`);
  });
}

it('ignores key order at every level of a deep event', () => {
  const depth = 5000;
  const a = parseJsonExact(`${'{"b":1,"a":'.repeat(depth)}0${'}'.repeat(depth)}`);
  const b = parseJsonExact(`${'{"a":'.repeat(depth)}0${',"b":1}'.repeat(depth)}`);
  expect(canonicalFingerprint(a, TIMESTAMP)).toBe(canonicalFingerprint(b, TIMESTAMP));
});

const deepPayload = (depth: number, leaf: string) =>
  `{"id":"deep-1","action":"deep.event","metadata":{"deep":${nestedArrays(depth, JSON.stringify(leaf))}}}`;

it('fingerprints a normalized event at 1,000 levels on every supported Node version', () => {
  const input = parseJsonExact(deepPayload(1000, 'leaf'));
  const result = normalizeEvent(input, { projectId: 'fictional', receivedAt: new Date(TIMESTAMP) });
  if (!result.ok) throw new Error(result.reason);
  expect(eventFingerprint(result.row)).toBe(retryFingerprint(input, 'fictional', new Date(TIMESTAMP), 'deep-1'));
});

it('matches retries of a stored 5,000-level event even on runtimes unable to stringify it', () => {
  const payload = deepPayload(5000, 'leaf');
  const stored = eventFingerprint({ payload, timestamp: TIMESTAMP });
  expect(stored).toMatch(/^v1:[a-f0-9]{64}$/);
  expect(retryFingerprint(parseJsonExact(payload), 'fictional', new Date(TIMESTAMP), 'deep-1')).toBe(stored);
  const changed = parseJsonExact(deepPayload(5000, 'other'));
  expect(retryFingerprint(changed, 'fictional', new Date(TIMESTAMP), 'deep-1')).not.toBe(stored);
});
