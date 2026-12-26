import type { AuditEvent } from '@logbird/contracts';
import { describe, expect, it } from 'vitest';
import {
  agentRun,
  changeMoments,
  compareFields,
  connects,
  cutEvents,
  doubts,
  historyScopes,
  isHiddenValue,
  recordChanges,
  valueAt,
} from './record-history';

type Change = AuditEvent['changes'][number];
const ROOM = { type: 'room', id: 'rm_12' };
const FOLIO = { type: 'folio', id: 'fol_31' };

// Fictional hotel data. Kinds are set as a current server stores them.
const change = (field: string, before: string | null, after: string | null, extra: Partial<Change> = {}): Change => ({
  field,
  before: before ?? '',
  after: after ?? '',
  beforeKind: before === null ? 'absent' : 'string',
  afterKind: after === null ? 'absent' : 'string',
  ...extra,
});

function event(id: string, timestamp: string, changes: Change[], patch: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id,
    projectId: 'fictional',
    timestamp,
    receivedAt: timestamp,
    environment: 'production',
    action: 'room.updated',
    category: 'room',
    outcome: 'success',
    severity: 'info',
    description: '',
    actor: null,
    impersonator: null,
    executor: null,
    tenant: { id: 'biz_harbor', name: 'Harbor Hotel' },
    source: null,
    targets: [{ ...ROOM, name: 'Garden room' }],
    changes,
    context: { operationId: '', parentEventId: '', requestId: '', traceId: '', ip: '', userAgent: '' },
    attributes: {},
    conformance: 100,
    schemaVersion: '1',
    sdk: '',
    ...patch,
  };
}

const T1 = '2026-12-01T09:00:00.000Z';
const T2 = '2026-12-02T09:00:00.000Z';
const T3 = '2026-12-03T09:00:00.000Z';
const ms = (iso: string) => Date.parse(iso);

describe('recordChanges', () => {
  it('leaves out a change that names another record, and never credits it to this one', () => {
    const checkIn = event(
      'evt_checkin',
      T1,
      [
        change('status', 'expected', 'checked_in', { record: FOLIO }),
        change('status', 'clean', 'occupied', { record: ROOM, commit: { state: 'committed', id: 'tx_900' } }),
        change('keycards', null, '2'),
      ],
      {
        targets: [
          { ...FOLIO, name: '' },
          { ...ROOM, name: '' },
        ],
      },
    );
    const changes = recordChanges([checkIn], ROOM);
    expect(changes.map((c) => [c.change.field, c.change.after, c.attribution, c.commit])).toEqual([
      ['status', 'occupied', 'stated', 'committed'],
      // The event names two records and this change names neither: it may belong to the folio.
      ['keycards', '2', 'not_stated', 'not_stated'],
    ]);
  });

  it('reads a change without a record as the only record the event names', () => {
    const [only] = recordChanges([event('evt_rate', T1, [change('rate', '450', '620')])], ROOM);
    expect(only?.attribution).toBe('only_record');
  });

  it('does not treat the listed targets as all of them when the event named more than Logbird indexes', () => {
    const cut = event('evt_bulk', T1, [change('rate', '450', '620')], { attributes: { 'logbird.truncated.targets': '80' } });
    expect(recordChanges([cut], ROOM)[0]?.attribution).toBe('not_stated');
  });

  it('recognizes a second record named only in another change', () => {
    const multi = event('evt_multi', T1, [change('rate', '1', '2'), change('balance', '1', '2', { record: FOLIO })]);
    expect(recordChanges([multi], ROOM)[0]?.attribution).toBe('not_stated');
  });

  it('orders by event time and takes a repeated event once', () => {
    const later = event('evt_b', T2, [change('rate', '620', '700')]);
    const earlier = event('evt_a', T1, [change('rate', '450', '620')]);
    expect(recordChanges([later, earlier, later], ROOM).map((c) => c.event.id)).toEqual(['evt_a', 'evt_b']);
  });
});

describe('valueAt', () => {
  const rate = recordChanges([event('evt_a', T1, [change('rate', '450', '620')]), event('evt_b', T2, [change('rate', '620', '700')])], ROOM);

  it('is the after of the last change up to the moment, and of the newest one for the latest', () => {
    expect(valueAt(rate, ms(T1))).toMatchObject({ side: 'after', source: { event: { id: 'evt_a' } } });
    expect(valueAt(rate, ms(T2) - 1)).toMatchObject({ side: 'after', source: { event: { id: 'evt_a' } } });
    expect(valueAt(rate, null)).toMatchObject({ side: 'after', source: { event: { id: 'evt_b' } } });
  });

  it('before the first change, is what that change says it replaced, marked as coming from a later change', () => {
    const value = valueAt(rate, ms(T1) - 1);
    expect(value).toMatchObject({ side: 'before', source: { event: { id: 'evt_a' } } });
    expect(value && doubts(value)).toEqual(['from_later_change']);
  });

  it('is unknown before a first change that does not say what it replaced', () => {
    const created = recordChanges([event('evt_new', T2, [change('rate', null, '450')])], ROOM);
    expect(valueAt(created, ms(T1))).toBeNull();
  });

  it('skips a change the producer reported as rolled back', () => {
    const undone = recordChanges(
      [
        event('evt_a', T1, [change('rate', '450', '620', { commit: { state: 'committed' } })]),
        event('evt_b', T2, [change('rate', '620', '9000', { commit: { state: 'rolled_back' } })]),
      ],
      ROOM,
    );
    expect(valueAt(undone, null)?.source.event.id).toBe('evt_a');
  });

  it('never reads success as a confirmed save: only a stated commit removes the doubt', () => {
    const unsure = recordChanges(
      [event('evt_a', T1, [change('rate', '450', '620', { commit: { state: 'unknown' } })], { outcome: 'success' })],
      ROOM,
    );
    const value = valueAt(unsure, null);
    expect(value && doubts(value)).toEqual(['commit_unknown']);
  });
});

describe('compareFields', () => {
  const events = [
    event('evt_a', T1, [change('rate', '450', '620'), change('status', 'clean', 'occupied')]),
    event('evt_b', T2, [change('rate', '620', '700')]),
    event('evt_c', T3, [change('rate', '700', '620'), change('note', null, '[redacted]')]),
  ];
  const changes = recordChanges(events, ROOM);
  const field = (rows: ReturnType<typeof compareFields>, name: string) => rows.find((row) => row.field === name);

  it('without a start, lists every field with its latest value and all its changes', () => {
    const rows = compareFields(changes, null, null);
    expect(rows.map((row) => row.field)).toEqual(['note', 'rate', 'status']);
    expect(field(rows, 'rate')).toMatchObject({ from: null, differs: null, to: { source: { event: { id: 'evt_c' } } } });
    expect(field(rows, 'rate')?.between).toHaveLength(3);
  });

  it('says a field that went back to its earlier value did not differ, and keeps the changes in between', () => {
    const rows = compareFields(changes, ms(T1), null);
    const rate = field(rows, 'rate');
    expect(rate?.differs).toBe(false);
    expect(rate?.between.map((c) => c.event.id)).toEqual(['evt_b', 'evt_c']);
  });

  it('reports a difference between two moments, and none for a field without a change between them', () => {
    const rows = compareFields(changes, ms(T1), ms(T2));
    expect(field(rows, 'rate')?.differs).toBe(true);
    expect(field(rows, 'status')).toMatchObject({ differs: false, between: [] });
  });

  it('cannot tell whether a redacted value differs', () => {
    const hidden = recordChanges(
      [event('evt_a', T1, [change('card', '[redacted]', '[redacted]')]), event('evt_b', T2, [change('card', '[redacted]', '[redacted]')])],
      ROOM,
    );
    expect(compareFields(hidden, ms(T1), null)[0]?.differs).toBeNull();
  });

  it('cannot compare with a moment nothing is recorded for', () => {
    const rows = compareFields(changes, ms(T1), null);
    // `note` was first recorded at T3 without a before: nothing says what it held at T1.
    expect(field(rows, 'note')).toMatchObject({ from: null, differs: null });
  });

  it('treats JSON values with reordered keys as the same value', () => {
    const json = (text: string): Partial<Change> => ({ beforeKind: 'json', afterKind: 'json', before: text, after: text });
    const tags = recordChanges(
      [
        event('evt_a', T1, [{ field: 'policy', ...json('{"a":1,"b":2}') } as Change]),
        event('evt_b', T2, [{ field: 'policy', ...json('{"b":2,"a":1}') } as Change]),
      ],
      ROOM,
    );
    expect(compareFields(tags, ms(T1), null)[0]?.differs).toBe(false);
  });
});

describe('connects', () => {
  const [a, b, c] = recordChanges(
    [
      event('evt_a', T1, [change('rate', '450', '620')]),
      event('evt_b', T2, [change('rate', '620', '700')]),
      event('evt_c', T3, [change('rate', '650', '800')]),
    ],
    ROOM,
  );

  it('is true when a change starts from the value the previous one ended with', () => {
    expect(b && connects(a, b)).toBe(true);
  });

  it('is false when a value in between was never recorded here', () => {
    expect(c && connects(b, c)).toBe(false);
  });

  it('cannot tell for the first change, a missing side or a hidden one', () => {
    expect(a && connects(undefined, a)).toBeNull();
    const [created, masked] = recordChanges(
      [event('evt_d', T1, [change('rate', null, '450')]), event('evt_e', T2, [change('rate', '****1111', '500')])],
      ROOM,
    );
    expect(masked && connects(created, masked)).toBeNull();
  });
});

it('recognises the markers the SDKs write for hidden content, whole or partial', () => {
  expect(['[redacted]', 'card ****1111', 'm***@***.com', '***.***.***.7'].map(isHiddenValue)).toEqual([true, true, true, true]);
  expect(['620', 'four stars ****', ''].map(isHiddenValue)).toEqual([false, false, false]);
});

it('lists each distinct event time once, newest first', () => {
  const changes = recordChanges(
    [event('evt_a', T1, [change('rate', '1', '2'), change('status', 'a', 'b')]), event('evt_b', T2, [change('rate', '2', '3')])],
    ROOM,
  );
  expect(changeMoments(changes)).toEqual([T2, T1]);
});

it('names the tenants and environments the events belong to, and no tenant for an event without one', () => {
  const scopes = historyScopes([
    event('evt_a', T1, []),
    event('evt_b', T2, [], { tenant: { id: 'biz_atlas', name: 'Atlas' }, environment: 'staging' }),
    event('evt_c', T3, [], { tenant: null }),
  ]);
  expect(scopes).toEqual({ tenants: ['biz_harbor', 'biz_atlas'], environments: ['production', 'staging'] });
});

it('finds the events whose change list was cut at ingest', () => {
  const cut = event('evt_cut', T1, [change('rate', '1', '2')], { attributes: { 'logbird.truncated.changes': '300' } });
  expect(cutEvents([cut, event('evt_ok', T2, [])]).map((e) => e.id)).toEqual(['evt_cut']);
});

it('reads an agent run only from the schema version it knows', () => {
  const run = { 'metadata.agent.schema': 'logbird.agent.v1', 'metadata.agent.runId': 'run_7' };
  const executor = { type: 'agent', id: 'pricing-agent', name: 'Pricing agent', jobId: '', attempt: 1 };
  expect(agentRun(event('evt_a', T1, [], { attributes: run, executor }))).toEqual({ runId: 'run_7', agent: 'Pricing agent' });
  expect(agentRun(event('evt_b', T1, [], { attributes: { ...run, 'metadata.agent.schema': 'logbird.agent.v2' } }))).toBeNull();
  expect(agentRun(event('evt_c', T1, []))).toBeNull();
});
