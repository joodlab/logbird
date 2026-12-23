import type { RecordState } from '@logbird/investigation';
import { beforeAll, expect, it } from 'vitest';
import { fixtureServer } from './fixture-server';
import { investigate } from './investigate';
import { scenario } from './scenario';

let found: Awaited<ReturnType<typeof investigate>>;
beforeAll(async () => {
  const server = fixtureServer(3);
  let clock = Date.parse('2026-11-03T09:00:00.000Z');
  found = await investigate(
    { reader: server.reader, send: (events) => server.receive(events, new Date((clock += 3_600_000))) },
    scenario(new Date('2026-11-02T08:00:00.000Z'), 'test'),
  );
});
const field = (state: RecordState, name: string) => state.fields.find((entry) => entry.field === name);

it('reads one hotel completely and never sees the other', () => {
  expect(found.evidence.reads.every((read) => read.complete)).toBe(true);
  expect(found.evidence.issues).toEqual([]);
  expect([...found.evidence.events.values()].map((event) => event.tenant?.id)).toEqual(Array(18).fill('biz_harbor_test'));
});

it('traces the wrong total to the import, and finds the other booking it touched', () => {
  expect(found.cause.causes).toMatchObject([{ eventId: 'evt_rate_v3_test' }, { eventId: 'evt_import_requested_test' }]);
  const caused = found.impact.records.filter(({ links }) => links.some((link) => link.relation === 'caused'));
  expect(caused.map(({ record }) => record.id)).toEqual(['bkg_501', 'bkg_502']);
  // The repeated report is a second source for the same version, not a second change.
  expect(found.beforeAndAfter.fields.find((entry) => entry.field === 'total')).toMatchObject({
    result: 'different',
    changedBy: [{ version: '2', evidence: [{}, {}] }],
  });
});

it('shows what the late event changed, and keeps the secret hidden', () => {
  expect(found.rateThen.gaps).toEqual([{ kind: 'missing_version', version: '2', replacedBy: '3' }]);
  expect(field(found.rateThen, 'minStay')).toMatchObject({ status: 'unconfirmed', lastStated: { text: '1' } });
  expect(found.rateNow.gaps).toEqual([]);
  expect(field(found.rateNow, 'minStay')).toMatchObject({ status: 'known', value: { text: '2' } });
  expect(field(found.rateNow, 'channelSecret')).toMatchObject({ status: 'hidden' });
});

it('leaves concurrent edits and an unacknowledged write open', () => {
  expect(field(found.block, 'held')).toMatchObject({ status: 'conflicting', candidates: [{ text: '6' }, { text: '2' }] });
  expect(field(found.guestNow, 'phone')).toMatchObject({ status: 'unconfirmed', lastStated: { text: '555-0100' } });
  expect(field(found.guestNow, 'tier')).toMatchObject({ status: 'known', value: { text: 'gold' } });
});

it('writes only the approved plan, once, and the history shows it', () => {
  const { dryRun, denied, unapproved, ownApproval, rolledBack, afterRollback, applied, again } = found.recovery;
  expect(dryRun.status).toBe('ready');
  expect([denied, unapproved, ownApproval, again].map((result) => result.status === 'refused' && result.stage)).toEqual([
    'authorize',
    'approve',
    'approve',
    'current',
  ]);
  expect(rolledBack.status).toBe('not_committed');
  expect(afterRollback).toMatchObject({ version: '3', fields: { total: { text: '54' } } });
  expect(applied).toMatchObject({ status: 'committed', version: '4', readBack: 'matches' });
  expect(found.recovered).toMatchObject({ status: 'complete', version: '4' });
  expect(field(found.recovered, 'total')).toMatchObject({ value: { text: '540' } });
  expect(field(found.recovered, 'note')).toMatchObject({ value: { text: 'Arrives after 22:00' } });
});

it('stops at a later edit and at the hotel rule for an invoiced booking', () => {
  expect(found.contested.conflicts.map(({ id }) => id)).toEqual(['later_change:3:total']);
  expect(found.contestedDryRun).toMatchObject({ status: 'refused', stage: 'validate' });
});
