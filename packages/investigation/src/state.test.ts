import { redact } from '@logbird/sdk';
import { describe, expect, it } from 'vitest';
import type { Checkpoint } from './evidence';
import { evidenceKnownAt } from './evidence';
import { booking, change, commit, day, evidenceOf, recordRead } from './fixtures';
import { compareRecord } from './compare';
import { type RecordState, reconstruct } from './state';

const compareVersions = (a: string, b: string) => Number(a) - Number(b);
/** A field in one word: its value's text, or its status. */
const shown = (state: RecordState) =>
  Object.fromEntries(
    state.fields.map((field) => [
      field.field,
      field.status === 'known' ? ('text' in field.value ? field.value.text : field.value.kind) : field.status,
    ]),
  );
const gaps = (state: RecordState) => state.gaps.map((gap) => gap.kind);

const created = commit(1, [change('total', undefined, 540), change('status', undefined, 'confirmed')]);
const history = [created, commit(2, [change('total', 540, 54)]), commit(3, [change('status', 'confirmed', 'cancelled')])];

describe('reconstruct', () => {
  it('follows stated versions and cites the change behind each field', () => {
    const state = reconstruct(evidenceOf(history), booking);
    expect(state).toMatchObject({
      status: 'complete',
      existence: 'exists',
      version: '3',
      versions: ['1', '2', '3'],
      otherFields: 'not_set',
      gaps: [],
    });
    expect(shown(state)).toEqual({ status: 'cancelled', total: '54' });
    expect(state.fields.find((field) => field.field === 'total')?.evidence).toEqual([
      { kind: 'event', eventId: 'evt_2', timestamp: day(2), receivedAt: day(2), change: { index: 0, side: 'after' } },
    ]);
  });

  it('answers for a time with the stated commit time, never the event timestamp', () => {
    // Recorded on day 5, committed on day 2.
    const evidence = evidenceOf([created, commit(2, [change('total', 540, 54)], { at: day(5), fact: { at: day(2) } })]);
    expect(shown(reconstruct(evidence, booking, { time: day(3) }))).toMatchObject({ total: '54' });
    expect(shown(reconstruct(evidence, booking, { time: day(1, '12:00') }))).toMatchObject({ total: '540' });
  });

  it('does not place a commit that states no time, unless a later version does', () => {
    const untimed = commit(2, [change('total', 540, 54)], { fact: { at: undefined } });
    const open = reconstruct(evidenceOf([created, untimed]), booking, { time: day(4) });
    expect(open.fields.find((field) => field.field === 'total')).toMatchObject({
      status: 'unconfirmed',
      lastStated: { text: '540' },
      reasons: ['time_unresolved'],
    });
    expect(shown(open)).toMatchObject({ status: 'confirmed' });
    expect(shown(reconstruct(evidenceOf([created, untimed, history[2]!]), booking, { time: day(4) }))).toMatchObject({ total: '54' });
  });

  it('reports times that contradict the version links instead of choosing', () => {
    const evidence = evidenceOf([created, commit(2, [change('total', 540, 54)], { fact: { at: day(6) } }), history[2]!]);
    const state = reconstruct(evidence, booking, { time: day(4) });
    expect(gaps(state)).toEqual(['time_unresolved', 'time_unresolved']);
    expect(shown(state)).toEqual({ total: 'unconfirmed', status: 'unconfirmed' });
  });

  it('knows the record did not exist before a stated creation, and nothing without one', () => {
    const before = { time: '2026-10-01T00:00:00.000Z' };
    expect(reconstruct(evidenceOf(history), booking, before)).toMatchObject({ status: 'complete', existence: 'not_created', otherFields: 'not_set' });
    expect(reconstruct(evidenceOf(history.slice(1)), booking, before)).toMatchObject({ status: 'unknown', existence: 'unknown' });
  });

  it('treats outcome success as no statement of a commit', () => {
    const state = reconstruct(evidenceOf([created, { id: 'evt_x', at: day(2), outcome: 'success', changes: [change('total', 540, 1)] }]), booking);
    expect(state.fields.find((field) => field.field === 'total')).toMatchObject({
      status: 'unconfirmed',
      lastStated: { text: '540' },
      reasons: ['unplaced_change'],
    });
    expect(state.gaps).toEqual([{ kind: 'unplaced_change', eventId: 'evt_x', settlement: 'unknown', mayChangeOtherFields: true }]);
  });

  it('ignores changes stated as rolled back or not committed', () => {
    const tried = (id: string, settlement: 'rolled_back' | 'not_committed') => ({
      id,
      at: day(2),
      changes: [change('total', 540, 1)],
      fact: { settlement },
    });
    expect(shown(reconstruct(evidenceOf([created, tried('a', 'rolled_back'), tried('b', 'not_committed')]), booking))).toMatchObject({
      total: '540',
    });
  });

  it('lets a confirmed version settle an unknown attempt at it', () => {
    const attempt = {
      id: 'evt_try',
      at: day(2),
      changes: [change('total', 540, 54)],
      fact: { settlement: 'unknown' as const, version: '2', previousVersion: '1' },
    };
    expect(reconstruct(evidenceOf([created, attempt]), booking).status).toBe('partial');
    expect(reconstruct(evidenceOf([created, attempt, history[1]!]), booking).status).toBe('complete');
  });

  it('merges a commit reported twice and keeps disagreeing reports apart', () => {
    const again = { ...history[1]!, id: 'evt_2_again' };
    const repeated = reconstruct(evidenceOf([...history, again]), booking);
    expect(repeated).toMatchObject({ status: 'complete' });
    expect(repeated.fields.find((field) => field.field === 'total')?.evidence).toHaveLength(2);
    const disagreeing = reconstruct(evidenceOf([...history, { ...again, changes: [change('total', 540, 55)] }]), booking);
    expect(gaps(disagreeing)).toEqual(['version_conflict']);
    expect(shown(disagreeing)).toEqual({ status: 'cancelled', total: 'conflicting' });
  });

  it('keeps concurrent versions as candidates and only what they agree on as known', () => {
    const rival = { ...commit(3, [change('status', 'confirmed', 'checked_in')]), id: 'evt_3b' };
    const state = reconstruct(evidenceOf([...history, { ...rival, fact: { version: '3b', previousVersion: '2' } }]), booking);
    expect(state).toMatchObject({ version: null, status: 'partial', gaps: [{ kind: 'concurrent_versions', versions: ['3', '3b'] }] });
    expect(shown(state)).toEqual({ status: 'conflicting', total: '54' });
  });

  it('shows a missing version, and what was last stated before it only when versions can be ordered', () => {
    const evidence = evidenceOf([created, history[2]!]);
    const unordered = reconstruct(evidence, booking);
    expect(unordered.version).toBeNull();
    expect(gaps(unordered)).toContain('unordered_versions');
    const ordered = reconstruct(evidence, booking, 'latest', { compareVersions });
    expect(ordered).toMatchObject({ version: '3', otherFields: 'unknown', gaps: [{ kind: 'missing_version', version: '2', replacedBy: '3' }] });
    expect(shown(ordered)).toEqual({ status: 'cancelled', total: 'unconfirmed' });
  });

  it('takes a late arrival into account only once it was received', () => {
    const late = { ...history[1]!, receivedAt: day(20) };
    const evidence = evidenceOf([created, late, history[2]!]);
    const then = reconstruct(evidenceKnownAt(evidence, day(10)), booking, { time: day(4) }, { compareVersions });
    expect(then).toMatchObject({ knownAt: day(10), status: 'partial' });
    expect(gaps(then)).toEqual(['missing_version']);
    expect(reconstruct(evidence, booking, { time: day(4) }, { compareVersions })).toMatchObject({ knownAt: null, status: 'complete' });
  });

  it('says hidden, not recorded and kind unknown instead of a value', () => {
    const changes = [change('card', undefined, '[redacted]'), change('note', undefined, undefined), { field: 'old', before: '', after: '' }];
    const state = reconstruct(evidenceOf([commit(1, changes)]), booking);
    expect(state.fields).toMatchObject([
      { field: 'card', status: 'hidden' },
      { field: 'note', status: 'unknown', reasons: ['value_not_recorded'] },
      { field: 'old', status: 'unknown', reasons: ['value_kind_unknown'] },
    ]);
  });

  it('does not present a value with redacted or uncopied parts as the value', () => {
    const changes = [
      change('note', undefined, 'card [redacted] on file'),
      change('guest', undefined, { city: 'Oslo', phone: '[redacted]' }),
      change('extras', undefined, { deep: '[Truncated after]' }),
      change('pin', undefined, '***'),
    ];
    const state = reconstruct(evidenceOf([commit(1, changes, { fact: { hiddenMarkers: ['***'] } })]), booking);
    expect(shown(state)).toEqual({ extras: 'unknown', guest: 'hidden', note: 'hidden', pin: 'hidden' });
  });

  it('does not present what the SDK detectors leave of a value as the value', () => {
    const values = {
      card: 'paid with 4111 1111 1111 1111',
      email: 'ask mina@example.com',
      phone: 'call +49 30 12345678',
      iban: 'DE89 3704 0044 0532 0130 00',
      ip: 'from 192.0.2.17',
      nested: { note: 'card 4111111111111111' },
    };
    const redacted = redact({ values: { builtins: { email: true, phone: true, iban: true, ipv4: true } } })({
      action: 'guest.saved',
      changes: Object.entries(values).map(([field, after]) => ({ field, after })),
    });
    const changes = (redacted.changes ?? []).map(({ field, after }) => change(field, undefined, after));
    const state = reconstruct(evidenceOf([commit(1, [...changes, change('plain', undefined, 'a *** b, **bold**')])]), booking);
    expect(state.fields.map((entry) => [entry.field, entry.status])).toEqual([
      ...Object.keys(values)
        .sort()
        .map((name) => [name, 'hidden']),
      ['plain', 'known'],
    ]);
  });

  it('reads an omitted side as not set only when the producer says so', () => {
    const removal = (omittedMeansNotSet: boolean) => commit(2, [change('total', 540, undefined)], { fact: { omittedMeansNotSet } });
    expect(shown(reconstruct(evidenceOf([created, removal(true)]), booking))).toMatchObject({ total: 'not_set' });
    expect(shown(reconstruct(evidenceOf([created, removal(false)]), booking))).toMatchObject({ total: 'unknown' });
  });

  it('stops carrying values across a version that does not list all its changes', () => {
    const partly = commit(2, [change('total', 540, 54)], { fact: { changesComplete: false } });
    const state = reconstruct(evidenceOf([created, partly]), booking);
    expect(state).toMatchObject({ otherFields: 'unknown', gaps: [{ kind: 'changes_incomplete', version: '2' }] });
    expect(shown(state)).toEqual({ status: 'unconfirmed', total: '54' });
    // The next commit states what it replaced.
    expect(shown(reconstruct(evidenceOf([created, partly, history[2]!]), booking, { version: '2' }))).toEqual({ status: 'confirmed', total: '54' });
  });

  it('does not trust a complete list that Logbird cut', () => {
    const cut = commit(2, [change('total', 540, 54)], { attributes: { 'logbird.truncated.changes': '300' } });
    expect(gaps(reconstruct(evidenceOf([created, cut]), booking))).toEqual(['changes_incomplete']);
  });

  it('reports a before value that the replaced version did not have', () => {
    const state = reconstruct(evidenceOf([created, commit(2, [change('total', 500, 54)])]), booking);
    expect(state).toMatchObject({ status: 'partial', gaps: [{ kind: 'before_mismatch', version: '2', field: 'total' }] });
  });

  it('does not combine a field with a path inside it', () => {
    const state = reconstruct(
      evidenceOf([commit(1, [change('guest', undefined, { city: 'Oslo' })]), commit(2, [change('guest.city', 'Oslo', 'Bergen')])]),
      booking,
    );
    expect(shown(state)).toEqual({ guest: 'unknown', 'guest.city': 'unknown' });
  });

  it('clears a deleted record and flags an update after it', () => {
    const removed = commit(4, [], { fact: { effect: 'delete' } });
    expect(reconstruct(evidenceOf([...history, removed]), booking)).toMatchObject({
      status: 'complete',
      existence: 'deleted',
      fields: [],
      otherFields: 'not_set',
    });
    const after = reconstruct(evidenceOf([...history, removed, commit(5, [change('total', undefined, 1)])]), booking);
    expect(after).toMatchObject({ existence: 'conflicting', gaps: [{ kind: 'update_after_delete', version: '5' }] });
  });

  it('never loops on versions that replace each other', () => {
    const evidence = evidenceOf([commit(2, [change('total', 1, 2)], { fact: { previousVersion: '3' } }), history[2]!]);
    expect(gaps(reconstruct(evidence, booking, { version: '3' }))).toContain('version_cycle');
  });

  it('says when the history was not read, or not for the time asked', () => {
    expect(gaps(reconstruct(evidenceOf(history, { reads: [] }), booking))).toEqual(['record_history_not_read']);
    expect(gaps(reconstruct(evidenceOf(history, { reads: [recordRead(booking, { complete: false, reason: 'read_timeout' })] }), booking))).toEqual([
      'record_history_not_read',
    ]);
    const short = recordRead(booking, { range: { from: day(1, '00:00'), to: day(4) } });
    expect(gaps(reconstruct(evidenceOf(history, { reads: [short] }), booking, { time: day(5) }))).toEqual(['outside_read_window']);
    expect(gaps(reconstruct(evidenceOf(history, { reads: [short, recordRead()] }), booking, { time: day(5) }))).toEqual([]);
  });
});

describe('checkpoints', () => {
  const checkpoint = (over: Partial<Checkpoint> = {}): Checkpoint => ({
    id: 'cp_2',
    record: booking,
    version: '2',
    source: 'nightly snapshot',
    observedAt: day(2, '12:00'),
    complete: true,
    fields: { total: { kind: 'number', text: '54' }, status: { kind: 'string', text: 'confirmed' } },
    ...over,
  });

  it('starts a history that begins after the record did', () => {
    const later = [history[2]!];
    expect(reconstruct(evidenceOf(later), booking)).toMatchObject({ status: 'partial', otherFields: 'unknown' });
    const state = reconstruct(evidenceOf(later, { checkpoints: [checkpoint()] }), booking);
    expect(state).toMatchObject({ status: 'complete', versions: ['2', '3'] });
    expect(shown(state)).toEqual({ status: 'cancelled', total: '54' });
    expect(state.fields.find((field) => field.field === 'total')?.evidence).toMatchObject([{ kind: 'checkpoint', checkpointId: 'cp_2' }]);
  });

  it('leaves fields a partial checkpoint does not list unknown', () => {
    const state = reconstruct(evidenceOf([history[2]!], { checkpoints: [checkpoint({ complete: false, fields: {} })] }), booking);
    expect(shown(state)).toEqual({ status: 'cancelled' });
    expect(state.otherFields).toBe('unknown');
  });

  it('shows a disagreement with the history as a conflict', () => {
    const state = reconstruct(
      evidenceOf(history, {
        checkpoints: [checkpoint({ fields: { total: { kind: 'number', text: '99' }, status: { kind: 'string', text: 'confirmed' } } })],
      }),
      booking,
    );
    expect(state.gaps).toEqual([{ kind: 'checkpoint_mismatch', version: '2', field: 'total', checkpointId: 'cp_2' }]);
    expect(shown(state)).toEqual({ status: 'cancelled', total: 'conflicting' });
  });

  it('never reveals a value the producer hid', () => {
    const hidden = [commit(1, [change('card', undefined, '[redacted]')]), commit(2, [])];
    const state = reconstruct(evidenceOf(hidden, { checkpoints: [checkpoint({ fields: { card: { kind: 'string', text: '4111' } } })] }), booking);
    expect(shown(state)).toEqual({ card: 'hidden' });
    expect(JSON.stringify(state)).not.toContain('4111');
  });
});

describe('compareRecord', () => {
  it('names the commits between two times, and a change that was undone', () => {
    const evidence = evidenceOf([...history, commit(4, [change('total', 54, 540)])]);
    const result = compareRecord(evidence, booking, { time: day(1) }, 'latest');
    expect(result).toMatchObject({ link: 'forward', otherFields: 'not_set' });
    expect(result.fields.map(({ field, result: outcome, changedBy }) => [field, outcome, changedBy.map(({ version }) => version)])).toEqual([
      ['status', 'different', ['3']],
      ['total', 'same', ['2', '4']],
    ]);
  });

  it('counts a creation between the two times', () => {
    const result = compareRecord(evidenceOf(history), booking, { time: '2026-10-01T00:00:00.000Z' }, { time: day(1) });
    expect(result).toMatchObject({
      link: 'forward',
      fields: [
        { field: 'status', result: 'different' },
        { field: 'total', result: 'different' },
      ],
    });
  });

  it('leaves two hidden values undetermined, with the change between them', () => {
    const evidence = evidenceOf([commit(1, [change('card', undefined, '[redacted]')]), commit(2, [change('card', '[redacted]', '[redacted]')])]);
    expect(compareRecord(evidence, booking, { version: '1' }, { version: '2' }).fields).toMatchObject([
      { result: 'undetermined', changedBy: [{ version: '2' }] },
    ]);
  });

  it('does not list changes between versions that are not linked', () => {
    expect(compareRecord(evidenceOf([created, history[2]!]), booking, { version: '1' }, { version: '3' })).toMatchObject({
      link: 'unlinked',
      fields: [{ changedBy: [] }, { changedBy: [] }],
    });
  });
});
