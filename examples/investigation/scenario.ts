import type { Checkpoint, RecordRef } from '@logbird/investigation';
import type { EventInput } from '@logbird/sdk';

// Harbor House is fictional, like every person, booking and price here.
export const rate: RecordRef = { type: 'rate_plan', id: 'rate_sea' };
export const booking501: RecordRef = { type: 'booking', id: 'bkg_501' };
export const booking502: RecordRef = { type: 'booking', id: 'bkg_502' };
export const roomBlock: RecordRef = { type: 'room_block', id: 'blk_7' };
export const guest: RecordRef = { type: 'guest', id: 'gst_9' };
export const folio: RecordRef = { type: 'folio', id: 'fol_31' };
export const room: RecordRef = { type: 'room', id: 'rm_12' };

interface Commit {
  record: RecordRef;
  state: 'committed' | 'not_committed' | 'rolled_back' | 'unknown';
  at?: string;
  version?: number;
  previousVersion?: number;
  effect?: 'create' | 'update' | 'delete';
}

/**
 * One day at Harbor House. A rate import with a misplaced decimal point repriced two bookings before anyone noticed.
 * `run` keeps ids apart when the scenario is sent to a real project more than once.
 */
export function scenario(start: Date, run: string) {
  const id = (name: string) => `evt_${name}_${run}`;
  const at = (minutes: number) => new Date(start.getTime() + minutes * 60_000).toISOString();
  const tenant = `biz_harbor_${run}`;
  const nour = { type: 'user', id: 'usr_nour', name: 'Nour (revenue)' };
  const sam = { type: 'user', id: 'usr_sam', name: 'Sam (front desk)' };
  const worker = (attempt: number) => ({ type: 'worker', id: 'rates-worker', jobId: `job_import_${run}`, attempt });

  /** An event about one record, with the producer's own statement of what became of it. */
  const about = (name: string, minutes: number, action: string, commit: Commit, event: Partial<EventInput> = {}): EventInput => ({
    id: id(name),
    occurredAt: at(minutes),
    action,
    outcome: 'success',
    tenant: { id: tenant, name: 'Harbor House' },
    targets: [{ ...commit.record }],
    ...event,
    metadata: {
      commit: { ...commit, ...(commit.state === 'committed' ? { at: at(minutes) } : {}), changesComplete: true, omittedMeansNotSet: true },
    },
  });
  const committed = (record: RecordRef, version: number): Commit =>
    version === 1 ? { record, state: 'committed', version, effect: 'create' } : { record, state: 'committed', version, previousVersion: version - 1 };

  /** What the front desk system states on each change instead: the record, its version and the transaction. */
  const stated = (record: RecordRef, version: number, transaction: string) => ({
    record: { ...record, version },
    commit: { state: 'committed' as const, id: transaction },
  });
  const frontDesk = (name: string, minutes: number, action: string, event: Partial<EventInput>): EventInput => ({
    id: id(name),
    occurredAt: at(minutes),
    action,
    outcome: 'success',
    source: 'front-desk',
    tenant: { id: tenant, name: 'Harbor House' },
    actor: sam,
    targets: [{ ...folio }],
    ...event,
  });

  const requested = id('import_requested');
  const imported = id('rate_v3');
  const operation = { operationId: `op_import_${run}` };
  const repriced = (name: string, record: RecordRef, minutes: number, before: number, after: number) =>
    about(name, minutes, 'booking.repriced', committed(record, 2), {
      actor: nour,
      executor: worker(2),
      context: { ...operation, parentEventId: imported },
      changes: [{ field: 'total', before, after }],
    });

  const early: EventInput[] = [
    about('rate_v1', 0, 'rate_plan.created', committed(rate, 1), {
      actor: nour,
      changes: [
        { field: 'nightly', after: 180 },
        { field: 'minStay', after: 1 },
        // The producer records that a secret is set, never its value.
        { field: 'channelSecret', after: '[redacted]' },
      ],
    }),
    about('booking501_v1', 10, 'booking.created', committed(booking501, 1), {
      actor: sam,
      changes: [
        { field: 'status', after: 'confirmed' },
        { field: 'nights', after: 3 },
        { field: 'total', after: 540 },
      ],
    }),
    about('booking502_v1', 12, 'booking.created', committed(booking502, 1), {
      actor: sam,
      changes: [
        { field: 'status', after: 'confirmed' },
        { field: 'nights', after: 2 },
        { field: 'total', after: 360 },
      ],
    }),
    {
      id: requested,
      occurredAt: at(60),
      action: 'rate_import.requested',
      outcome: 'success',
      tenant: { id: tenant },
      actor: nour,
      targets: [{ ...rate }],
      context: operation,
    },
    // First attempt: the transaction was rolled back, so its changes never took effect.
    about(
      'import_attempt1',
      61,
      'rate_plan.updated',
      { record: rate, state: 'rolled_back' },
      {
        outcome: 'failure',
        actor: nour,
        executor: worker(1),
        context: { ...operation, parentEventId: requested },
        changes: [{ field: 'nightly', before: 180, after: 18 }],
      },
    ),
    about('rate_v3', 62, 'rate_plan.updated', committed(rate, 3), {
      actor: nour,
      executor: worker(2),
      context: { ...operation, parentEventId: requested },
      changes: [{ field: 'nightly', before: 180, after: 18 }],
    }),
    repriced('booking501_v2', booking501, 63, 540, 54),
    // The worker lost the answer to its first send and reported the same commit again under a new id.
    repriced('booking501_v2_again', booking501, 63, 540, 54),
    repriced('booking502_v2', booking502, 63, 360, 36),
    about(
      'refund_denied',
      70,
      'booking.refund',
      { record: booking501, state: 'not_committed' },
      {
        outcome: 'denied',
        description: 'Refused: missing permission booking:refund',
        actor: sam,
        changes: [{ field: 'total', before: 54, after: 0 }],
      },
    ),
    about('booking501_v3', 75, 'booking.updated', committed(booking501, 3), {
      actor: sam,
      changes: [{ field: 'note', after: 'Arrives after 22:00' }],
    }),
    // Someone changed the wrong total again before the mistake was found.
    about('booking502_v3', 80, 'booking.updated', committed(booking502, 3), { actor: sam, changes: [{ field: 'total', before: 36, after: 30 }] }),
    about('block_v1', 20, 'room_block.created', committed(roomBlock, 1), {
      actor: nour,
      changes: [
        { field: 'held', after: 4 },
        { field: 'floor', after: 2 },
      ],
    }),
    // Two nodes accepted an edit of version 1 at the same time.
    about(
      'block_v2a',
      90,
      'room_block.updated',
      { record: roomBlock, state: 'committed', version: 2, previousVersion: 1 },
      { actor: nour, changes: [{ field: 'held', before: 4, after: 6 }] },
    ),
    about(
      'block_v2b',
      90,
      'room_block.updated',
      { record: roomBlock, state: 'committed', version: 3, previousVersion: 1 },
      { actor: sam, changes: [{ field: 'held', before: 4, after: 2 }] },
    ),
    // Capture began when this guest was already at version 7.
    about('guest_v8', 95, 'guest.updated', committed(guest, 8), { actor: sam, changes: [{ field: 'tier', before: 'silver', after: 'gold' }] }),
    about(
      'guest_maybe',
      97,
      'guest.updated',
      { record: guest, state: 'unknown' },
      {
        outcome: 'unknown',
        description: 'Connection lost before the commit was acknowledged',
        actor: sam,
        changes: [{ field: 'phone', before: '555-0100', after: '555-0199' }],
      },
    ),
    // One check-in changes two records in one transaction, and does not say whose field `keycards` is.
    frontDesk('checked_in', 100, 'stay.checked_in', {
      targets: [{ ...folio }, { ...room }],
      changes: [
        { field: 'status', before: 'expected', after: 'checked_in', ...stated(folio, 5, 'tx_900') },
        { field: 'guarantee', after: 'Card [redacted] on file', ...stated(folio, 5, 'tx_900') },
        { field: 'status', before: 'clean', after: 'occupied', ...stated(room, 11, 'tx_900') },
        { field: 'keycards', after: 2 },
      ],
    }),
    frontDesk('charged', 102, 'folio.charged', {
      changes: [
        { field: 'balance', before: 0, after: 120, ...stated(folio, 6, 'tx_901') },
        { field: 'status', before: 'checked_in', after: 'in_house', ...stated(folio, 6, 'tx_901') },
      ],
    }),
    frontDesk('adjusted', 104, 'folio.adjusted', {
      changes: [
        { field: 'balance', before: 120, after: 12, ...stated(folio, 7, 'tx_902') },
        { field: 'guarantee', before: 'Card [redacted] on file', after: 'none', ...stated(folio, 7, 'tx_902') },
      ],
    }),
    // The change says it was committed, and the event's own metadata says it was rolled back.
    frontDesk('checked_out', 106, 'folio.closed', {
      changes: [{ field: 'status', before: 'in_house', after: 'checked_out', ...stated(folio, 8, 'tx_903') }],
      metadata: { commit: { record: folio, state: 'rolled_back' } },
    }),
    // Another hotel's booking with the same id.
    {
      ...about('other_hotel', 15, 'booking.created', committed(booking501, 1), { changes: [{ field: 'total', after: 999 }] }),
      tenant: { id: `biz_cedar_${run}` },
    },
  ];
  // A tablet that was offline sent this after everything above had been received.
  const late = [about('rate_v2', 30, 'rate_plan.updated', committed(rate, 2), { actor: nour, changes: [{ field: 'minStay', before: 1, after: 2 }] })];

  const checkpoints: Checkpoint[] = [
    {
      id: `snapshot_${run}`,
      record: guest,
      version: '7',
      source: 'nightly guest snapshot',
      observedAt: at(5),
      complete: true,
      fields: { tier: { kind: 'string', text: 'silver' }, phone: { kind: 'string', text: '555-0100' } },
    },
  ];
  return { scope: { tenant, environment: 'production' }, early, late, checkpoints, id, at };
}
