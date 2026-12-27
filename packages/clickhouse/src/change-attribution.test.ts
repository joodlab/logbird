import { parseJsonExact } from '@logbird/contracts';
import { expect, it } from 'vitest';
import { normalizeEvent } from './normalize';
import { toEvent } from './queries';

const at = { projectId: 'fictional', receivedAt: new Date('2026-12-20T14:00:00Z') };
function normalize(changes: unknown, extra: object = {}) {
  const result = normalizeEvent({ action: 'rooms.updated', occurredAt: '2026-12-20T13:59:00Z', changes, ...extra }, at);
  if (!result.ok) throw new Error(result.reason);
  return result;
}
const evidence = (changes: unknown, extra?: object) =>
  toEvent(normalize(changes, extra).row).changes.map(({ record, commit }) => ({ record, commit }));

it('keeps the record, version and commit stated on each change, and nothing on the others', () => {
  const changes = parseJsonExact(`[
    {"field":"status","after":"READY","record":{"type":"room","id":"12","version":9007199254740993},"commit":{"state":"committed","id":"tx-1"}},
    {"field":"status","after":"READY","record":{"type":"room","id":13},"commit":{"state":"unknown"}},
    {"field":"status","after":"READY"}
  ]`);
  const { row, warning } = normalize(changes);
  expect(warning).toBeNull();
  expect(toEvent(row).changes).toStrictEqual([
    {
      field: 'status',
      before: '',
      after: 'READY',
      beforeKind: 'absent',
      afterKind: 'string',
      record: { type: 'room', id: '12', version: '9007199254740993' },
      commit: { state: 'committed', id: 'tx-1' },
    },
    {
      field: 'status',
      before: '',
      after: 'READY',
      beforeKind: 'absent',
      afterKind: 'string',
      record: { type: 'room', id: '13' },
      commit: { state: 'unknown' },
    },
    { field: 'status', before: '', after: 'READY', beforeKind: 'absent', afterKind: 'string' },
  ]);
});

it('never derives a record from the targets or a commit from the outcome', () => {
  const stated = { outcome: 'success', targets: [{ type: 'room', id: '12' }] };
  const { row, warning } = normalize([{ field: 'status', after: 'READY' }], stated);
  expect(warning).toBeNull();
  expect([row.changes_record_type, row.changes_record_id, row.changes_record_version, row.changes_commit_state, row.changes_commit_id]).toEqual([
    [],
    [],
    [],
    [],
    [],
  ]);
  expect(toEvent(row).changes[0]).not.toHaveProperty('record');
  expect(toEvent(row).changes[0]).not.toHaveProperty('commit');
  // A record that is not among the targets is kept as stated.
  expect(evidence([{ field: 'status', record: { type: 'room', id: '99' } }], stated)).toEqual([{ record: { type: 'room', id: '99' } }]);
});

it.each([
  ['half a record', { record: { type: 'room' } }, {}],
  ['an id without a type', { record: { id: '12' } }, {}],
  ['a record that is not an object', { record: 'room:12' }, {}],
  ['an id over the limit, never cut', { record: { type: 'room', id: 'x'.repeat(257) } }, {}],
  ['a type over the limit', { record: { type: 'x'.repeat(65), id: '12' } }, {}],
  ['an id with a lone surrogate', { record: { type: 'room', id: '12\uD800' } }, {}],
  ['an unusable version', { record: { type: 'room', id: '12', version: { n: 1 } } }, { record: { type: 'room', id: '12' } }],
  ['an unknown commit state', { commit: { state: 'success', id: 'tx-1' } }, {}],
  ['a boolean commit', { commit: true }, {}],
  ['an unusable commit id', { commit: { state: 'committed', id: ['tx'] } }, { commit: { state: 'committed' } }],
] as const)('leaves out %s and says so', (_, stated, kept) => {
  const { row, warning } = normalize([{ field: 'status', ...stated }]);
  expect(toEvent(row).changes).toEqual([{ field: 'status', before: '', after: '', beforeKind: 'absent', afterKind: 'absent', ...kept }]);
  expect(warning).toContain('1 change states a record or commit that cannot be used');
  expect(JSON.parse(row.payload).changes[0]).toMatchObject(JSON.parse(JSON.stringify(stated)));
});

it('treats null as not stated, and trims like target ids', () => {
  const { row, warning } = normalize([
    { field: 'a', record: null, commit: null },
    { field: 'b', record: { type: ' room ', id: ' 12 ', version: null }, commit: { state: 'rolled_back', id: null } },
  ]);
  expect(warning).toBeNull();
  expect(toEvent(row).changes.map(({ record, commit }) => ({ record, commit }))).toEqual([
    {},
    { record: { type: 'room', id: '12' }, commit: { state: 'rolled_back' } },
  ]);
});

it('keeps the arrays in step when the indexed changes are capped', () => {
  const { row } = normalize(Array.from({ length: 257 }, (_, i) => ({ field: `f${i}`, record: { type: 'room', id: i } })));
  expect(row.changes_record_id).toHaveLength(256);
  expect(toEvent(row).changes.at(-1)).toMatchObject({ field: 'f255', record: { type: 'room', id: '255' } });
});

it('reads rows stored before the columns existed', () => {
  const {
    changes_record_type: _type,
    changes_record_id: _id,
    changes_record_version: _version,
    changes_commit_state: _state,
    changes_commit_id: _commit,
    ...old
  } = normalize([{ field: 'status', after: 'READY' }]).row;
  expect(toEvent(old).changes).toStrictEqual([{ field: 'status', before: '', after: 'READY', beforeKind: 'absent', afterKind: 'string' }]);
});

it('claims nothing when an in-process value serializes to a different change', () => {
  const change = { field: 'status', record: { type: 'room', id: '12' }, toJSON: () => ({ field: 'other', record: { type: 'room', id: '13' } }) };
  expect(evidence([change])).toEqual([{}]);
});
