import type { AuditEvent } from '@logbird/sdk/read';
import { describe, expect, it } from 'vitest';
import { affectedRecords } from './cause';
import { changeAttribution } from './change-attribution';
import { commitMetadata } from './commit-metadata';
import { createEvidence, type Interpret, type RecordRef } from './evidence';
import { booking, change, day, event, type FixtureEvent, recordRead, scope } from './fixtures';
import { planRecovery, type PlanRequest } from './recovery';
import { reconstruct } from './state';

type Change = AuditEvent['changes'][number];
const room: RecordRef = { type: 'room', id: 'rm_1' };
const both = [booking, room];
const tx = (id: string, state: NonNullable<Change['commit']>['state'] = 'committed') => ({ state, id });
const on = (record: RecordRef, version?: string) => ({ ...record, ...(version ? { version } : {}) });
const total = (before: unknown, after: unknown, version: string, commit: Change['commit'] = tx(`tx_${version}`)): Change => ({
  ...change('total', before, after),
  record: on(booking, version),
  ...(commit ? { commit } : {}),
});
/** `metadata.commit` as the server flattens it into attributes. */
const metadata = (values: Record<string, string>) => ({
  attributes: {
    'metadata.commit.record.type': 'booking',
    'metadata.commit.record.id': 'bkg_1',
    ...Object.fromEntries(Object.entries(values).map(([key, value]) => [`metadata.commit.${key}`, value])),
  },
});
const facts = (input: Omit<FixtureEvent, 'id'>) => changeAttribution(event({ id: 'evt', ...input }));
const evidenceOf = (events: FixtureEvent[], interpret: Interpret = changeAttribution) =>
  createEvidence({ scope, horizon: null, reads: [recordRead(), recordRead(room)], events: events.map(event), interpret });
const field = (state: ReturnType<typeof reconstruct>, name: string) => state.fields.find((entry) => entry.field === name);

describe('changeAttribution', () => {
  it('gives each record only the changes that name it, and assumes nothing else', () => {
    const changes = [total(540, 54, '4', tx('tx_1')), { ...change('status', 'clean', 'taken'), record: on(room, '9'), commit: tx('tx_1') }];
    const stated = { settlement: 'committed', statedBy: 'changes[]', effect: 'unknown', commitId: 'tx_1' };
    // Exactly these keys: no previous version, commit time or claim that every change is listed.
    expect(facts({ targets: both, changes })).toEqual([
      { ...stated, record: booking, version: '4', changes: [{ index: 0 }] },
      { ...stated, record: room, version: '9', changes: [{ index: 1 }] },
    ]);
    const evidence = evidenceOf([{ id: 'evt', targets: both, changes }]);
    expect(evidence.facts).toMatchObject([
      { at: null, changesComplete: false },
      { at: null, changesComplete: false },
    ]);
    expect(field(reconstruct(evidence, booking), 'status')).toBeUndefined();
    expect(field(reconstruct(evidence, room), 'status')).toMatchObject({ status: 'known', value: { text: 'taken' } });
  });

  it.each<[string, Partial<Change>, object[]]>([
    ['a record without a commit', { record: on(room, '9') }, [{ record: room, settlement: 'unknown', version: '9' }]],
    [
      'a commit without a record',
      { commit: tx('tx_1') },
      [
        { record: booking, settlement: 'unknown', commitId: 'tx_1' },
        { record: room, settlement: 'unknown', commitId: 'tx_1' },
      ],
    ],
    [
      'a rollback without a record',
      { commit: tx('tx_1', 'rolled_back') },
      [
        { record: booking, settlement: 'rolled_back' },
        { record: room, settlement: 'rolled_back' },
      ],
    ],
    [
      'nothing',
      {},
      [
        { record: booking, settlement: 'unknown', statedBy: null },
        { record: room, settlement: 'unknown', statedBy: null },
      ],
    ],
  ])('keeps a change that states %s open, next to one that states both', (_, statement, expected) => {
    const found = facts({ targets: both, outcome: 'success', changes: [total(1, 2, '4'), { ...change('note', 'a', 'b'), ...statement }] });
    expect(found).toMatchObject([
      { record: booking, settlement: 'committed', changes: [{ index: 0 }] },
      ...expected.map((fact) => ({ ...fact, changes: [{ index: 1 }] })),
    ]);
  });

  it('leaves events that state nothing on their changes to metadata.commit and to your own interpreter', () => {
    const plain = [change('total', 540, 54)];
    const legacy = event({ id: 'evt', changes: plain, ...metadata({ state: 'committed', version: '2', previousVersion: '1' }) });
    expect(changeAttribution(legacy)).toEqual(commitMetadata(legacy));
    expect(facts({ changes: plain })).toBeNull();
    const own: Interpret = ({ id }) => [{ record: booking, settlement: 'committed', statedBy: id, version: '2', changes: 'all' }];
    const evidence = evidenceOf(
      [
        { id: 'mine', changes: plain },
        { id: 'stated', changes: [total(54, 60, '3')] },
      ],
      (input) => changeAttribution(input) ?? own(input),
    );
    expect(evidence.facts.map(({ statedBy, version }) => [statedBy, version])).toEqual([
      ['mine', '2'],
      ['changes[]', '3'],
    ]);
  });

  it('completes the changes with metadata.commit when the two agree', () => {
    const more = {
      state: 'committed',
      version: '4',
      previousVersion: '3',
      at: day(2),
      effect: 'update',
      changesComplete: 'true',
      omittedMeansNotSet: 'true',
    };
    const whole = { settlement: 'committed', version: '4', previousVersion: '3', at: day(2), changesComplete: true, omittedMeansNotSet: true };
    expect(facts({ changes: [total(540, 54, '4'), total(1, 2, '4')], ...metadata(more) })).toMatchObject([
      { ...whole, commitId: 'tx_4', statedBy: 'changes[] and metadata.commit', changes: [{ index: 0 }, { index: 1 }] },
    ]);
    // It speaks for all changes, so a silent one is covered. Its links are for one version, so two versions get none.
    const [silent] = facts({ changes: [total(540, 54, '4', { state: 'committed' }), change('note', 'a', 'b')], ...metadata(more) }) ?? [];
    expect(silent).toMatchObject({ ...whole, changes: [{ index: 0 }, { index: 1 }] });
    // Nor does a commit id on only some changes of that version split it. Two different ids do.
    const partly = (...ids: string[]) =>
      facts({ changes: [change('note', 'a', 'b'), ...ids.map((id) => total(1, 2, '4', tx(id)))], ...metadata(more) });
    expect(partly('tx_4')).toMatchObject([{ ...whole, commitId: 'tx_4', changes: [{ index: 0 }, { index: 1 }] }]);
    expect(partly('tx_4', 'tx_5')).toHaveLength(3);
    const { version: _, ...unversioned } = more;
    const split = facts({ changes: [total(540, 54, '4'), total(54, 60, '5')], ...metadata(unversioned) }) ?? [];
    expect(split.map(({ version }) => version)).toEqual(['4', '5']);
    for (const fact of split) for (const key of ['previousVersion', 'at', 'changesComplete']) expect(fact).not.toHaveProperty(key);
  });

  it.each<[string, Record<string, string>, Partial<Change>, RecordRef[]]>([
    ['record', { state: 'committed' }, { record: on(room, '4') }, [room, booking]],
    ['version', { state: 'committed', version: '5' }, {}, [booking]],
    ['commit state', { state: 'rolled_back' }, {}, [booking]],
    ['knowledge of the commit', { state: 'unknown' }, {}, [booking]],
  ])('uses neither side when a change and metadata.commit disagree on the %s', (_, legacy, over, records) => {
    const input = {
      id: 'evt',
      targets: both,
      changes: [{ ...total(540, 54, '4'), ...over }, change('note', 'a', 'b')],
      ...metadata({ ...legacy, previousVersion: '3', changesComplete: 'true' }),
    };
    const evidence = evidenceOf([input]);
    expect(evidence.issues).toMatchObject([{ kind: 'statements_conflict', id: 'evt' }]);
    expect(evidence.facts.filter(({ settlement }) => settlement === 'conflicting').map(({ record }) => record)).toEqual(records);
    // metadata.commit is discredited for the other change too.
    expect(evidence.facts.filter(({ changes }) => changes[0]?.index === 1)).toMatchObject([{ settlement: 'unknown' }, { settlement: 'unknown' }]);
    for (const record of records) expect(reconstruct(evidence, record)).toMatchObject({ status: 'unknown', version: null });
  });

  it('takes a denial and a rollback as agreeing that nothing was committed', () => {
    const [fact] = facts({ changes: [total(1, 2, '4', tx('t', 'rolled_back'))], ...metadata({ state: 'not_committed' }) }) ?? [];
    expect(fact).toMatchObject({ settlement: 'rolled_back' });
  });

  it('never takes a redaction marker for an id, a version or a statement', () => {
    const hidden = '[redacted]';
    const changes = [
      { ...change('total', 1, 2), record: { type: 'booking', id: hidden, version: '4' }, commit: tx(hidden) },
      { ...change('note', 'a', 'b'), record: on(booking, hidden), commit: tx('tx_1') },
    ];
    expect(facts({ targets: both, changes })).toEqual([
      expect.objectContaining({ record: booking, settlement: 'unknown', changes: [{ index: 0 }] }),
      expect.objectContaining({ record: room, settlement: 'unknown', changes: [{ index: 0 }] }),
      { record: booking, settlement: 'committed', statedBy: 'changes[]', effect: 'unknown', commitId: 'tx_1', changes: [{ index: 1 }] },
    ]);
    expect(JSON.stringify(facts({ targets: both, changes }))).not.toContain(hidden);
    const legacy = facts({ ...metadata({ state: 'committed', version: hidden, effect: hidden }) });
    expect(legacy).toMatchObject([{ effect: 'unknown' }]);
    expect(legacy?.[0]).not.toHaveProperty('version');
    expect(facts({ ...metadata({ state: hidden }) })).toBeNull();
  });

  it('keeps hidden values hidden on the record they belong to', () => {
    const changes = [
      { ...change('card', undefined, 'Visa [redacted]'), record: on(booking, '1'), commit: tx('t') },
      { ...change('card', undefined, 'none'), record: on(room, '1'), commit: tx('t') },
    ];
    const evidence = evidenceOf([{ id: 'evt', targets: both, changes }]);
    expect(field(reconstruct(evidence, booking), 'card')).toMatchObject({ status: 'hidden' });
    expect(field(reconstruct(evidence, room), 'card')).toMatchObject({ status: 'known' });
  });

  it('finds a record that only a change names', () => {
    const evidence = evidenceOf([{ id: 'evt', changes: [{ ...change('status', 'clean', 'taken'), record: on(room, '9'), commit: tx('t') }] }]);
    expect(evidence.issues).toEqual([]);
    expect(affectedRecords(evidence, 'evt').records).toMatchObject([
      { record: booking, links: [{ effect: 'named' }] },
      { record: room, links: [{ effect: 'committed' }] },
    ]);
    // Uninterpreted, the change may have reached either.
    expect(evidenceOf([{ id: 'evt', changes: evidence.events.get('evt')?.changes ?? [] }], () => null).facts.map(({ record }) => record)).toEqual(
      both,
    );
  });
});

describe('statements about one commit or version', () => {
  it('leaves versions unordered and undated, whatever their numbers and timestamps suggest', () => {
    const evidence = evidenceOf([
      { id: 'one', at: day(1), changes: [total(undefined, 540, '1')] },
      { id: 'two', at: day(2), changes: [total(540, 54, '2')] },
    ]);
    const state = reconstruct(evidence, booking);
    expect(state).toMatchObject({ status: 'partial', version: null });
    expect(state.gaps).toContainEqual({ kind: 'unordered_versions', versions: ['1', '2'] });
    expect(reconstruct(evidence, booking, { time: day(3) }).gaps).toContainEqual({ kind: 'time_unresolved', version: '2' });
  });

  it('does not say a record exists after a commit that may have deleted it', () => {
    const existence = (after: unknown) => reconstruct(evidenceOf([{ id: 'evt', changes: [total(54, after, '2')] }]), booking).existence;
    expect(existence(60)).toBe('exists');
    expect(existence(undefined)).toBe('unknown');
  });

  it('joins partial reports of one version, and separates those that contradict each other', () => {
    const note = (commit: Change['commit']): Change => ({ ...change('note', 'a', 'b'), record: on(booking, '2'), ...(commit ? { commit } : {}) });
    const linked = { id: 'outbox', changes: [change('total', 540, 54)] };
    const more = { state: 'committed', version: '2', previousVersion: '1', at: day(2) };
    const agreeing = evidenceOf([
      { ...linked, ...metadata(more) },
      { id: 'desk', changes: [note({ state: 'committed' })] },
    ]);
    const state = reconstruct(agreeing, booking, { version: '2' });
    expect(state.gaps).not.toContainEqual({ kind: 'version_conflict', version: '2' });
    expect([field(state, 'total'), field(state, 'note')]).toMatchObject([{ status: 'known' }, { status: 'known' }]);
    expect(state.gaps).toContainEqual({ kind: 'missing_version', version: '1', replacedBy: '2' });

    // A list said to be complete leaves no room for another change, and one version has one commit.
    const complete = evidenceOf([
      { ...linked, ...metadata({ ...more, changesComplete: 'true' }) },
      { id: 'desk', changes: [note(tx('t'))] },
    ]);
    const twoCommits = evidenceOf([
      { id: 'a', changes: [note(tx('t1'))] },
      { id: 'b', changes: [note(tx('t2'))] },
    ]);
    for (const evidence of [complete, twoCommits])
      expect(reconstruct(evidence, booking, { version: '2' }).gaps).toContainEqual({ kind: 'version_conflict', version: '2' });
  });

  it('trusts no statement about a commit id that both happened and did not', () => {
    const events = [
      { id: 'yes', changes: [total(540, 54, '2', tx('t'))] },
      { id: 'no', targets: [room], changes: [{ ...change('status', 'a', 'b'), record: on(room), commit: tx('t', 'rolled_back') }] },
    ];
    const evidence = evidenceOf(events);
    expect(evidence.facts.map(({ settlement }) => settlement)).toEqual(['conflicting', 'conflicting']);
    expect(evidence.issues.map(({ kind, id }) => [kind, id])).toEqual([
      ['statements_conflict', 'no'],
      ['statements_conflict', 'yes'],
    ]);
    // Another source can use the same id for another commit.
    const elsewhere = createEvidence({
      ...evidence,
      events: events.map((input) => ({ ...event(input), source: input.id })),
    });
    expect(elsewhere.issues).toEqual([]);
  });

  it('settles an unconfirmed change only by a report of the same change', () => {
    const attempt = (after: number) => [
      { id: 'maybe', changes: [total(540, after, '2', { state: 'unknown' })] },
      { id: 'sure', changes: [total(540, 54, '2')] },
    ];
    const unplaced = (after: number) => reconstruct(evidenceOf(attempt(after)), booking).gaps.filter((gap) => gap.kind === 'unplaced_change');
    expect(unplaced(54)).toEqual([]);
    expect(unplaced(60)).toMatchObject([{ eventId: 'maybe' }]);
  });
});

describe('recovery from per-change evidence', () => {
  const history: FixtureEvent[] = [
    { id: 'one', at: day(1), changes: [total(undefined, 540, '1')] },
    { id: 'two', at: day(2), changes: [total(540, 54, '2')] },
  ];
  const plan = (events: FixtureEvent[], over: Partial<PlanRequest> = {}) =>
    planRecovery({
      evidence: evidenceOf(events),
      record: booking,
      reverses: ['2'],
      restoreTo: { version: '1' },
      current: { version: '2', fields: { total: { kind: 'number', text: '54' } } },
      ...over,
    }).conflicts.map(({ id, acceptable }) => [id, acceptable]);

  it('asks an approver to vouch for an order the evidence does not state', () => {
    expect(plan(history)).toEqual([['history_not_linked:2', true]]);
  });

  it.each<[string, FixtureEvent, string]>([
    ['no record', { id: 'x', targets: both, changes: [{ ...change('total', 54, 60), commit: tx('x') }] }, 'unplaced_change:x:total'],
    ['no commit', { id: 'x', changes: [{ ...change('total', 54, 60), record: on(booking) }] }, 'unplaced_change:x:total'],
    ['nothing at all', { id: 'x', changes: [change('total', 54, 60)] }, 'unplaced_change:x:total'],
    ['two opposite things', { id: 'x', changes: [total(54, 60, '3')], ...metadata({ state: 'rolled_back' }) }, 'unplaced_change:x:total'],
    ['another value for one version', { id: 'x', changes: [total(540, 55, '2')] }, 'statements_conflict:2:total'],
  ])('lets nobody approve past a change of the field that states %s', (_, doubtful, id) => {
    expect(plan([...history, doubtful])).toContainEqual([id, false]);
  });

  it('uses the links an application adds from its own version scheme', () => {
    const interpret: Interpret = (input) =>
      changeAttribution(input)?.map((fact) => (fact.version === '2' ? { ...fact, previousVersion: '1' } : fact)) ?? null;
    expect(plan(history, { evidence: evidenceOf(history, interpret) })).toEqual([['changes_incomplete:2', true]]);
  });

  it('is not held up by such a change of another field or record', () => {
    const elsewhere: FixtureEvent[] = [
      { id: 'x', changes: [change('note', 'a', 'b')] },
      { id: 'y', targets: both, changes: [{ ...change('total', 1, 2), record: on(room) }] },
    ];
    expect(plan([...history, ...elsewhere])).toEqual([['history_not_linked:2', true]]);
  });

  it('refuses a version that is only stated by contradictory evidence', () => {
    const disputed = [history[0]!, { ...history[1]!, ...metadata({ state: 'not_committed' }) }];
    expect(() => plan(disputed)).toThrow(RangeError);
  });
});
