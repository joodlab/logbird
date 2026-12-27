import { describe, expect, it, vi } from 'vitest';
import { commitMetadata } from './commit-metadata';
import { type ChangeFact, createEvidence, evidenceKnownAt } from './evidence';
import { booking, change, commit, day, event, evidenceOf, scope } from './fixtures';
import { reconstruct } from './state';
import { sameValue } from './values';

describe('createEvidence', () => {
  it('leaves other tenants and environments out before interpreting them, naming only the id', () => {
    const interpret = vi.fn(() => []);
    const evidence = createEvidence({
      scope,
      horizon: null,
      reads: [],
      interpret,
      events: [
        event({ id: 'mine' }),
        event({ id: 'theirs', tenant: 'biz_other', changes: [change('total', 1, 987_654)] }),
        event({ id: 'staging', environment: 'staging' }),
      ],
    });
    expect([...evidence.events.keys()]).toEqual(['mine']);
    expect(interpret).toHaveBeenCalledOnce();
    expect(evidence.issues.map((issue) => [issue.kind, issue.id])).toEqual([
      ['outside_scope', 'theirs'],
      ['outside_scope', 'staging'],
    ]);
    expect(JSON.stringify([evidence.issues, [...evidence.events]])).not.toContain('987654');
  });

  it.each<[string, Partial<ChangeFact>]>([
    ['a record the event does not name', { record: { type: 'booking', id: 'bkg_other' } }],
    ['a change the event does not have', { changes: [{ index: 4 }] }],
    ['a settlement that is not one', { settlement: 'success' as never }],
    ['a time without a zone', { at: '2026-11-02T09:00:00' }],
  ])('refuses %s and keeps the changes unsettled', (_, fact) => {
    const evidence = evidenceOf([commit(1, [change('total', undefined, 540)], { fact })]);
    expect(evidence.issues).toMatchObject([{ kind: 'fact_refused', id: 'evt_1' }]);
    expect(evidence.facts).toMatchObject([{ settlement: 'unknown', statedBy: null, record: booking }]);
  });

  it('survives an interpreter that throws, without repeating its message', () => {
    const evidence = evidenceOf([{ id: 'evt', changes: [change('total', 1, 2)] }], {
      interpret: () => {
        throw new RangeError('total 987654');
      },
    });
    expect(evidence.issues).toEqual([{ kind: 'interpreter_failed', id: 'evt', detail: 'RangeError' }]);
    expect(evidence.facts).toMatchObject([{ settlement: 'unknown' }]);
  });

  it('trusts neither of two contents stored under one id, also in an earlier view', () => {
    const one = commit(1, [change('total', undefined, 540)]);
    const evidence = evidenceOf([one, { ...one, changes: [change('total', undefined, 1)] }]);
    for (const view of [evidence, evidenceKnownAt(evidence, day(9))]) {
      expect(view.issues).toMatchObject([{ kind: 'versions_differ', id: 'evt_1' }]);
      expect(reconstruct(view, booking).status).toBe('unknown');
    }
    expect(evidenceOf([one, one]).issues).toEqual([]);
  });
});

describe('commitMetadata', () => {
  const read = (attributes: Record<string, string>) => commitMetadata(event({ id: 'evt', outcome: 'success', attributes }));

  it('reads only what the producer wrote', () => {
    expect(read({})).toBeNull();
    const base = { 'metadata.commit.record.type': 'booking', 'metadata.commit.record.id': 'bkg_1' };
    expect(read(base)).toBeNull();
    expect(read({ ...base, 'metadata.commit.state': 'committed', 'metadata.commit.version': '4' })).toEqual([
      {
        record: booking,
        settlement: 'committed',
        statedBy: 'metadata.commit',
        changes: 'all',
        changesComplete: false,
        omittedMeansNotSet: false,
        version: '4',
      },
    ]);
  });
});

describe('sameValue', () => {
  const json = (text: string) => ({ kind: 'json' as const, text });
  it.each([
    [json('{"a":1,"b":[1,2]}'), json('{"b":[1,2],"a":1}'), true],
    [json('[1,2]'), json('[2,1]'), false],
    [json('{"a":1}'), json('[["a",1]]'), false],
    [json('[{"a":1}]'), json('[[["a",1]]]'), false],
    [json('{"b":1,"id":9007199254740993}'), json('{"id":9007199254740992,"b":1}'), false],
    [{ kind: 'number' as const, text: '10' }, { kind: 'string' as const, text: '10' }, false],
  ])('%j and %j: %s', (a, b, same) => {
    expect(sameValue(a, b)).toBe(same);
  });
});
