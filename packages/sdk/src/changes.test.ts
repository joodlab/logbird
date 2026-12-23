import { EVENT_LIMITS } from '@logbird/contracts';
import { afterEach, expect, it, vi } from 'vitest';
import { MAX_CHANGES, truncatedChanges } from './changes';
import { changesBetween, Logbird } from './index';

afterEach(() => vi.unstubAllGlobals());

it('keeps the cap equal to the server limit', () => {
  expect(MAX_CHANGES).toBe(EVENT_LIMITS.changes);
});

it('lists the differing fields as dot paths, deep for plain objects', () => {
  const before = { name: 'Garden room', rate: 120, address: { city: 'Lisbon', zip: '1000' }, tags: ['quiet'], same: { a: 1 } };
  const after = { name: 'Garden room', rate: 135, address: { city: 'Porto', zip: '1000' }, tags: ['quiet', 'view'], same: { a: 1 } };
  expect(changesBetween(before, after)).toEqual([
    { field: 'rate', before: 120, after: 135 },
    { field: 'address.city', before: 'Lisbon', after: 'Porto' },
    { field: 'tags', before: ['quiet'], after: ['quiet', 'view'] },
  ]);
});

it('states the given record and commit on every change', () => {
  const record = { type: 'room', id: 12, version: 7 };
  const changes = changesBetween({ rate: 1, name: 'a' }, { rate: 2 }, { record, commit: { state: 'committed', id: 'tx-1' } });
  record.id = 13;
  expect(changes).toEqual([
    { field: 'rate', before: 1, after: 2, record: { type: 'room', id: 12, version: 7 }, commit: { state: 'committed', id: 'tx-1' } },
    { field: 'name', before: 'a', record: { type: 'room', id: 12, version: 7 }, commit: { state: 'committed', id: 'tx-1' } },
  ]);
});

it('compares arrays by index on request', () => {
  const changes = changesBetween({ lines: [{ qty: 1 }, { qty: 2 }] }, { lines: [{ qty: 1 }, { qty: 3 }, { qty: 4 }] }, { arrays: 'index' });
  expect(changes).toEqual([
    { field: 'lines.1.qty', before: 2, after: 3 },
    { field: 'lines.2.qty', after: 4 },
  ]);
});

it('records added and removed fields without the missing side, and a missing record as empty', () => {
  expect(changesBetween({ a: 1, gone: 'x', blank: undefined }, { a: 1, added: true, blank: undefined })).toEqual([
    { field: 'gone', before: 'x' },
    { field: 'added', after: true },
  ]);
  expect(changesBetween(undefined, { id: 7, address: { city: 'Faro' } })).toEqual([
    { field: 'id', after: 7 },
    { field: 'address.city', after: 'Faro' },
  ]);
  expect(changesBetween({ id: 7 }, null)).toEqual([{ field: 'id', before: 7 }]);
  // null is a value, not an empty object.
  expect(changesBetween({ address: null }, { address: { city: 'Faro' } })).toEqual([{ field: 'address', before: null, after: { city: 'Faro' } }]);
});

it('compares dates by time and records them as ISO text, and values with toJSON by their JSON', () => {
  const decimal = (value: string) => ({ toJSON: () => value, internal: Math.random() });
  const changes = changesBetween(
    { at: new Date('2026-11-29T10:00:00Z'), same: new Date(5), price: Object.setPrototypeOf(decimal('1.10'), class {}.prototype) },
    { at: new Date('2026-11-29T11:00:00Z'), same: new Date(5), price: Object.setPrototypeOf(decimal('1.20'), class {}.prototype) },
  );
  expect(changes).toEqual([
    { field: 'at', before: '2026-11-29T10:00:00.000Z', after: '2026-11-29T11:00:00.000Z' },
    { field: 'price', before: '1.10', after: '1.20' },
  ]);
});

it('ignores paths and globs, and limits to an allow-list', () => {
  const before = { updatedAt: 1, name: 'a', meta: { etag: 'x', v: 1 }, room: { etag: 'y', rate: 1 }, secret: { pin: 1 } };
  const after = { updatedAt: 2, name: 'b', meta: { etag: 'x2', v: 2 }, room: { etag: 'y2', rate: 2 }, secret: { pin: 2 } };
  expect(changesBetween(before, after, { ignore: ['updatedAt', '*.etag', 'secret'] }).map((c) => c.field)).toEqual(['name', 'meta.v', 'room.rate']);
  expect(changesBetween(before, after, { only: ['room.rate', 'name'] }).map((c) => c.field)).toEqual(['name', 'room.rate']);
  expect(changesBetween(before, after, { only: ['room'], ignore: ['**.etag'] }).map((c) => c.field)).toEqual(['room.rate']);
  expect(changesBetween(before, after, { ignore: ['*At', 'm*'] }).map((c) => c.field)).toEqual(['name', 'room.etag', 'room.rate', 'secret.pin']);
});

it('stops at maxDepth and records the deeper object whole', () => {
  const deep = (value: number) => ({ a: { b: { c: { d: { e: { f: value } } } } } });
  expect(changesBetween(deep(1), deep(2))).toEqual([{ field: 'a.b.c.d.e', before: { f: 1 }, after: { f: 2 } }]);
  expect(changesBetween(deep(1), deep(2), { maxDepth: 1 })).toEqual([{ field: 'a', before: deep(1).a, after: deep(2).a }]);
});

it('does not hang on cycles and records them as text', () => {
  const before: Record<string, unknown> = { name: 'a' };
  before.self = before;
  const after: Record<string, unknown> = { name: 'b' };
  after.self = after;
  const changes = changesBetween(before, after);
  expect(changes[0]).toEqual({ field: 'name', before: 'a', after: 'b' });
  expect(() => JSON.stringify(changes)).not.toThrow();
  const loop: unknown[] = [];
  loop.push(loop);
  expect(changesBetween({ list: [] }, { list: loop })).toEqual([{ field: 'list', before: [], after: ['[Circular]'] }]);
});

it('copies values when called, so a later mutation is not recorded', () => {
  const after = { tags: ['a'] };
  const changes = changesBetween({ tags: [] }, after);
  after.tags.push('b');
  expect(changes).toEqual([{ field: 'tags', before: [], after: ['a'] }]);
});

it('caps at the server limit and warns through the client when the event is sent', async () => {
  const before = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`f${i}`, i]));
  const after = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`f${i}`, i + 1]));
  const changes = changesBetween(before, after);
  expect(changes).toHaveLength(256);
  expect(changesBetween(before, after, { limit: 10 })).toHaveLength(10);
  expect(changesBetween(before, after, { limit: 1000 })).toHaveLength(256);
  const onWarning = vi.fn();
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    const events = JSON.parse(String(init.body)).events as { id: string }[];
    return Response.json({ accepted: events.length, ids: events.map((event) => event.id), rejected: [], warnings: [] }, { status: 202 });
  });
  vi.stubGlobal('fetch', fetcher);
  const client = new Logbird({ endpoint: 'http://logbird.test', apiKey: 'fixture', onWarning });
  client.track({ action: 'room.bulk_updated', changes });
  client.track({ action: 'room.updated', changes: changesBetween({ a: 1 }, { a: 2 }) });
  await client.shutdown();
  expect(onWarning).toHaveBeenCalledOnce();
  expect(onWarning).toHaveBeenCalledWith({ code: 'changes_truncated', field: 'changes', count: 300, limit: 256 });
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1].body)).events[0].changes).toHaveLength(256);
});

// --- PR #433 review fixes (item 6) ---

it('6a applies ignore and only inside arrays and values recorded whole', () => {
  const before = { lines: [{ qty: 1, etag: 'a' }], room: { rate: 1, etag: 'x', deep: { note: 'n1', keep: 1 } } };
  const after = { lines: [{ qty: 1, etag: 'b' }], room: { rate: 1, etag: 'y', deep: { note: 'n2', keep: 1 } } };
  // Only ignored content differs, also inside a whole array and past maxDepth: no change.
  expect(changesBetween(before, after, { ignore: ['**.etag', '**.note'], maxDepth: 1 })).toEqual([]);
  const changed = changesBetween(before, { ...after, lines: [{ qty: 2, etag: 'b' }] }, { ignore: ['**.etag', '**.note'] });
  expect(changed).toEqual([{ field: 'lines', before: [{ qty: 1 }], after: [{ qty: 2 }] }]);
  expect(changesBetween({ room: { rate: 1, secret: 's1' } }, { room: { rate: 2, secret: 's2' } }, { only: ['room.rate'], maxDepth: 1 })).toEqual([
    { field: 'room', before: { rate: 1 }, after: { rate: 2 } },
  ]);
});

it('6b a reused reference pair never hides a later real change', () => {
  const shared = { v: 1 };
  const other = { v: 1 };
  const before = { a: [shared, shared], b: { x: shared } };
  const after = { a: [other, { v: 2 }], b: { x: other } };
  expect(changesBetween(before, after)).toEqual([{ field: 'a', before: [{ v: 1 }, { v: 1 }], after: [{ v: 1 }, { v: 2 }] }]);
  const node = { n: 1 };
  expect(changesBetween({ list: [node, node] }, { list: [node, { n: 3 }] })).toHaveLength(1);
  // The same differing pair reached through two fields: the second comparison must not reuse a stale "equal".
  const x = { v: 1 };
  const y = { v: 2 };
  expect(changesBetween({ a: [x], b: [x] }, { a: [y], b: [y] }).map((change) => change.field)).toEqual(['a', 'b']);
});

it('6c records added and removed empty objects and arrays, and treats a non-object record as empty', () => {
  expect(changesBetween({}, { address: {}, tags: [] })).toEqual([
    { field: 'address', after: {} },
    { field: 'tags', after: [] },
  ]);
  expect(changesBetween({ meta: {} }, {})).toEqual([{ field: 'meta', before: {} }]);
  expect(changesBetween(5 as never, { a: 1 })).toEqual([{ field: 'a', after: 1 }]);
});

it('6d applies toJSON before enumerating, on plain objects too', () => {
  const money = (amount: string) => ({ amount, currency: 'EUR', toJSON: () => `${amount} EUR` });
  expect(changesBetween({ price: money('10') }, { price: money('12') })).toEqual([{ field: 'price', before: '10 EUR', after: '12 EUR' }]);
  expect(changesBetween({ price: money('10') }, { price: money('10') })).toEqual([]);
});

it('6e never reads an ignored or unselected property, and records a throwing getter without throwing', () => {
  const read = vi.fn(() => 'secret');
  const withGetter = (value: number) => Object.defineProperty({ value }, 'secret', { get: read, enumerable: true });
  expect(changesBetween(withGetter(1), withGetter(2), { ignore: ['secret'] })).toEqual([{ field: 'value', before: 1, after: 2 }]);
  expect(changesBetween(withGetter(1), withGetter(2), { only: ['value'] })).toEqual([{ field: 'value', before: 1, after: 2 }]);
  expect(read).not.toHaveBeenCalled();
  const throwing = Object.defineProperty({ ok: 1 }, 'bad', {
    get() {
      throw new Error('fixture');
    },
    enumerable: true,
  });
  expect(() => changesBetween({ ok: 1 }, throwing)).not.toThrow();
  expect(changesBetween({ ok: 1 }, throwing)).toEqual([{ field: 'bad', after: '[Unreadable]' }]);
});

it('6f bounds deep input without RangeError and says truncated, never circular, for a real deep change', () => {
  const chain = (depth: number, leaf: number) => {
    let node: Record<string, unknown> = { leaf };
    for (let i = 0; i < depth; i++) node = { next: node };
    return node;
  };
  expect(() => changesBetween(chain(20_000, 1), chain(20_000, 2))).not.toThrow();
  const changed = changesBetween({ deep: chain(80, 1) }, { deep: chain(80, 2) });
  expect(changed).toHaveLength(1);
  expect(JSON.stringify(changed)).toContain('[Truncated before]');
  expect(JSON.stringify(changed)).not.toContain('[Circular]');
  // Identical deep content is not a change.
  expect(changesBetween({ deep: chain(80, 1) }, { deep: chain(80, 1) })).toEqual([]);
});

// Key redaction rules apply to each dot segment of `changes[].field` (#434).
it('redacts a change whose dot-path field matches a key rule', async () => {
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    const events = JSON.parse(String(init.body)).events as { id: string }[];
    return Response.json({ accepted: events.length, ids: events.map((event) => event.id), rejected: [], warnings: [] }, { status: 202 });
  });
  vi.stubGlobal('fetch', fetcher);
  const client = new Logbird({ endpoint: 'http://logbird.test', apiKey: 'fixture', redaction: { keys: /^pin$/ } });
  client.track({ action: 'account.updated', changes: changesBetween({ account: { pin: '1234' } }, { account: { pin: '9876' } }) });
  await client.shutdown();
  const sent = JSON.parse(String(fetcher.mock.calls[0]?.[1].body)).events[0].changes[0];
  expect(JSON.stringify(sent)).not.toContain('1234');
  expect(JSON.stringify(sent)).not.toContain('9876');
});

it('cr 2 bounds total copy work for shared references and reports an incomplete diff', () => {
  let shared: Record<string, unknown> = { v: 0 };
  for (let i = 0; i < 20; i++) shared = { left: shared, right: shared };
  const started = performance.now();
  const changes = changesBetween({ payload: shared, name: 'a' }, { payload: shared, name: 'b' });
  expect(performance.now() - started).toBeLessThan(2000);
  expect(changes.map((change) => change.field)).toContain('name');
  expect(truncatedChanges({ action: 'x', changes })).toMatchObject([{ code: 'changes_truncated', field: 'changes', incomplete: true }]);
  // Ordinary repeated references still compare correctly and report nothing.
  const node = { n: 1 };
  const small = changesBetween({ a: node, b: node }, { a: node, b: { n: 2 } });
  expect(small).toEqual([{ field: 'b.n', before: 1, after: 2 }]);
  expect(truncatedChanges({ action: 'x', changes: small })).toEqual([]);
});

it('keeps one warning for each cut comparison in a combined list, without showing it on the changes', () => {
  const fields = (n: number, value: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, value]));
  const cut = (n: number, limit: number, id: string) => changesBetween(fields(n, 1), fields(n, 2), { limit, record: { type: 'room', id } });
  const first = cut(5, 2, '12');
  const second = cut(9, 3, '14');
  const whole = changesBetween({ rate: 90 }, { rate: 95 });
  const warnings = (changes: typeof whole) => truncatedChanges({ action: 'rooms.updated', changes });
  const expected = [
    { code: 'changes_truncated', field: 'changes', count: 5, limit: 2 },
    { code: 'changes_truncated', field: 'changes', count: 9, limit: 3 },
  ];
  expect(warnings([...first, ...whole, ...second])).toEqual(expected);
  expect(warnings([first, whole, second].flat())).toEqual(expected);
  expect(warnings(first.concat(second).filter((change) => change.field === 'f1'))).toEqual(expected);
  expect(warnings([...whole, { field: 'state', after: 'CLEAN' }])).toEqual([]);
  // A plain list an older SDK or the application built is still accepted, and nothing extra is visible or sent.
  expect(first[0]).toStrictEqual({ field: 'f0', before: 1, after: 2, record: { type: 'room', id: '12' } });
  expect(JSON.stringify(first[0])).toBe('{"field":"f0","before":1,"after":2,"record":{"type":"room","id":"12"}}');
});

it('compares root keys across object and array records, and keeps nested object <-> array changes whole (#437)', () => {
  expect(changesBetween({ '0': 'old' }, ['new'])).toEqual([{ field: '0', before: 'old', after: 'new' }]);
  expect(changesBetween(['same'], { '0': 'same' })).toEqual([]);
  expect(changesBetween(['a', 'b'], { '0': 'a' })).toEqual([{ field: '1', before: 'b' }]);
  expect(changesBetween({ list: { '0': 'x' } }, { list: ['x'] })).toEqual([{ field: 'list', before: { '0': 'x' }, after: ['x'] }]);
});

// --- #437 follow-ups ---

it('compares array slots and collections as they appear in JSON', () => {
  expect(changesBetween({ a: [undefined] }, { a: [null] })).toEqual([]);
  expect(changesBetween({ a: [undefined] }, { a: [] })).toEqual([{ field: 'a', before: [null], after: [] }]);
  expect(changesBetween({ a: new Map([['k', 1]]), b: new Set([1]) }, { a: {}, b: {} })).toEqual([]);
});

const chain = (depth: number, leaf: Record<string, unknown>) => {
  let node: Record<string, unknown> = leaf;
  for (let i = 0; i < depth; i++) node = { next: node };
  return node;
};

it('distinguishes changes past the copy depth without sending a fingerprint (#437)', () => {
  const [change] = changesBetween({ deep: chain(80, { leaf: 1 }) }, { deep: chain(80, { leaf: 2 }) });
  const before = JSON.stringify(change?.before);
  const after = JSON.stringify(change?.after);
  expect(before).toContain('[Truncated before]');
  expect(after).toContain('[Truncated after]');
  expect(before).not.toBe(after);
  // A change readable above the copy depth keeps the plain marker.
  const shallow = changesBetween({ deep: chain(80, { leaf: 1 }), n: 1 }, { deep: chain(80, { leaf: 1 }), n: 2 }, { maxDepth: 1 });
  expect(shallow).toEqual([{ field: 'n', before: 1, after: 2 }]);
  const mixed = changesBetween({ a: { n: 1, deep: chain(80, { leaf: 1 }) } }, { a: { n: 2, deep: chain(80, { leaf: 1 }) } }, { maxDepth: 1 });
  expect(JSON.stringify(mixed)).toContain('"[Truncated]"');
  expect(JSON.stringify(mixed)).not.toContain('[Truncated before]');
});

it('applies ignore and only past the copy depth, without reading left-out properties (#437)', () => {
  const read = vi.fn(() => 'secret');
  const leaf = (value: number, etag: string) => Object.defineProperty({ value, etag }, 'secret', { get: read, enumerable: true });
  expect(changesBetween({ deep: chain(80, leaf(1, 'a')) }, { deep: chain(80, leaf(1, 'b')) }, { ignore: ['**.etag', '**.secret'] })).toEqual([]);
  expect(read).not.toHaveBeenCalled();
  expect(
    changesBetween({ deep: chain(80, { value: 1, etag: 'a' }) }, { deep: chain(80, { value: 1, etag: 'b' }) }, { only: ['deep.**.value'] }),
  ).toEqual([]);
  expect(changesBetween({ deep: chain(80, leaf(1, 'a')) }, { deep: chain(80, leaf(2, 'a')) }, { ignore: ['**.etag', '**.secret'] })).toHaveLength(1);
  // Deep cycles and the client's depth guard: identical content compares equal, and nothing throws.
  const loop = (): Record<string, unknown> => {
    const node: Record<string, unknown> = { v: 1 };
    node.self = node;
    return node;
  };
  expect(changesBetween({ deep: chain(80, loop()) }, { deep: chain(80, loop()) })).toEqual([]);
  expect(changesBetween({ deep: chain(80, loop()) }, { deep: chain(80, { v: 1, self: '[Circular]' }) })).toHaveLength(1);
  expect(changesBetween({ deep: chain(5000, { leaf: 1 }) }, { deep: chain(5000, { leaf: 1 }) })).toEqual([]);
  expect(changesBetween({ deep: chain(5000, { leaf: 1 }) }, { deep: chain(5000, { leaf: 2 }) })).toHaveLength(1);
});

it('compares boxed primitives by their JSON values even past the copy depth', () => {
  for (const [a, b] of [
    [1, 2],
    [true, false],
    ['a', 'b'],
  ]) {
    const before = { deep: chain(80, { v: Object(a) }) };
    expect(changesBetween(before, { deep: chain(80, { v: Object(b) }) })).toHaveLength(1);
    expect(changesBetween(before, { deep: chain(80, { v: a }) })).toEqual([]);
    expect(changesBetween(before, { deep: chain(80, { v: Object(b) }) }, { ignore: ['**.v'] })).toEqual([]);
  }
});

it('carries wildcard matches across deep paths and resets them for siblings', () => {
  const before = { a: chain(8000, { updatedAt: 1 }), b: { updatedAt: 1 } };
  const after = { a: chain(8000, { updatedAt: 2 }), b: { updatedAt: 2 } };
  expect(changesBetween(before, after, { ignore: ['a.**.*At'] })).toEqual([{ field: 'b.updatedAt', before: 1, after: 2 }]);
  expect(changesBetween(before, after, { only: ['**.**.b.*At'] })).toEqual([{ field: 'b.updatedAt', before: 1, after: 2 }]);
});

it('compares two unreadable values as equal, shallow and deep (#437)', () => {
  const throwing = () =>
    Object.defineProperty({ ok: 1 }, 'bad', {
      get() {
        throw new Error('fixture');
      },
      enumerable: true,
    });
  expect(changesBetween(throwing(), throwing())).toEqual([]);
  expect(changesBetween({ deep: chain(80, throwing()) }, { deep: chain(80, throwing()) })).toEqual([]);
  expect(changesBetween({ deep: chain(80, throwing()) }, { deep: chain(80, { ok: 1, bad: '[Unreadable]' }) })).toHaveLength(1);
  const toJSONThrows = {
    toJSON: () => {
      throw new Error('fixture');
    },
  };
  expect(changesBetween({ v: toJSONThrows }, { v: toJSONThrows })).toEqual([]);
  expect(changesBetween({ v: 1 }, { v: toJSONThrows })).toEqual([{ field: 'v', before: 1, after: '[Unreadable]' }]);
});

it('keeps own __proto__ keys as fields, never the prototype (#437)', () => {
  const parse = (json: string) => JSON.parse(json) as object;
  expect(changesBetween(parse('{"__proto__":{"a":1}}'), parse('{"__proto__":{"a":2}}'))).toEqual([{ field: '__proto__.a', before: 1, after: 2 }]);
  expect(changesBetween({}, parse('{"__proto__":1}'))).toEqual([{ field: '__proto__', after: 1 }]);
  const removed = changesBetween(parse('{"__proto__":{}}'), {});
  expect(removed.map((change) => change.field)).toEqual(['__proto__']);
  expect(JSON.stringify(removed)).toBe('[{"field":"__proto__","before":{}}]');
  const whole = changesBetween({ list: parse('{"__proto__":{"a":1}}') }, { list: [] });
  expect(JSON.stringify(whole[0]?.before)).toBe('{"__proto__":{"a":1}}');
  expect(Object.getPrototypeOf(whole[0]?.before)).toBe(Object.prototype);
});

it('passes toJSON the key JSON.stringify passes: the property name, an index, and "" for the record (#437)', () => {
  const keys: string[] = [];
  const spy = () => ({ toJSON: (key: string) => (keys.push(key), key) });
  const record = Object.assign(spy(), {});
  changesBetween(record, { a: spy(), list: [spy()] });
  changesBetween({}, { a: spy(), list: [spy()] }, { arrays: 'index' });
  expect(keys).toEqual(['', 'a', '0', 'a', '0']);
});
