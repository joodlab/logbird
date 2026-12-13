import type { AuditEvent } from '@logbird/contracts';
import { describe, expect, it } from 'vitest';
import { anchorShift, eventRowLabel, insertedAbove, isReplaced, namesWhole, nextRowIndex, prependedCount, resolveCursor } from './row-navigation';

function event(patch: Partial<AuditEvent>): AuditEvent {
  return {
    id: 'evt_1',
    timestamp: '2026-11-05T10:00:00.000Z',
    receivedAt: '2026-11-05T10:00:00.000Z',
    environment: 'production',
    action: 'booking.cancelled',
    category: 'booking',
    outcome: 'success',
    severity: 'info',
    description: '',
    actor: null,
    impersonator: null,
    executor: null,
    tenant: null,
    source: null,
    targets: [],
    changes: [],
    context: { operationId: '', parentEventId: '', requestId: '', traceId: '', ip: '', userAgent: '' },
    attributes: {},
    conformance: 0,
    schemaVersion: '1',
    sdk: '',
    ...patch,
  } as AuditEvent;
}

const vera = { type: 'user', id: 'usr_vera', name: 'Vera Validator', email: 'vera@example.test' };
const now = Date.parse('2026-11-05T12:00:00.000Z');

describe('eventRowLabel', () => {
  it('summarises the sentence, outcome, action and time', () => {
    const label = eventRowLabel(event({ actor: vera, targets: [{ type: 'booking', id: 'bk_1', name: 'B-1042' }] as AuditEvent['targets'] }), now);
    expect(label.startsWith('Vera Validator ')).toBe(true);
    expect(label).toContain('B-1042');
    expect(label).toContain(', success, booking.cancelled, ');
    // Ends with the zone: "UTC", or the city of any browser zone ("Berlin time", "Port-au-Prince time").
    expect(label).toMatch(/ (UTC|\S.* time)$/);
  });

  it('names the actor when the producer description leaves them out', () => {
    const label = eventRowLabel(event({ actor: vera, description: 'Booking cancelled', outcome: 'failure' }), now);
    expect(label).toMatch(/^Booking cancelled, by Vera Validator, failure, booking\.cancelled, /);
  });

  it('says support did it, as whom, once', () => {
    const label = eventRowLabel(
      event({
        actor: vera,
        description: 'Booking cancelled',
        impersonator: { type: 'user', id: 'usr_sam', name: 'Sam Support' } as AuditEvent['impersonator'],
      }),
      now,
    );
    expect(label).toMatch(/^Booking cancelled, done by support agent Sam Support while acting as Vera Validator, success, /);
    expect(label).not.toContain('impersonating');
    expect(label).not.toContain('by Vera Validator,');
  });

  it('does not repeat the actor when the generated sentence already names them (n1)', () => {
    const label = eventRowLabel(
      event({ actor: vera, impersonator: { type: 'user', id: 'usr_sam', name: 'Sam Support' } as AuditEvent['impersonator'] }),
      now,
    );
    expect(label.startsWith('Vera Validator ')).toBe(true);
    expect(label).toContain(', done by support agent Sam Support, success, ');
    expect(label.split('Vera Validator')).toHaveLength(2);
  });

  it('names the support agent by id and an unknown customer when names are missing', () => {
    const label = eventRowLabel(event({ impersonator: { id: 'support_2', name: '' } as AuditEvent['impersonator'] }), now);
    expect(label).toContain('done by support agent support_2 while acting as an unknown customer');
  });

  it('includes the background job and its try', () => {
    const label = eventRowLabel(
      event({ actor: vera, executor: { type: 'worker', id: 'billing-worker', name: 'Billing worker', jobId: 'job_42', attempt: 3 } }),
      now,
    );
    expect(label).toContain(', Background job job_42, run by Billing worker, try 3, ');
  });

  it('does not repeat the action when it is the whole sentence', () => {
    const label = eventRowLabel(event({}), now);
    expect(label.split('booking.cancelled')).toHaveLength(2);
  });
});

describe('nextRowIndex', () => {
  it('moves one row with the arrows and clamps at the ends', () => {
    expect(nextRowIndex('ArrowDown', 2, 10, 5)).toBe(3);
    expect(nextRowIndex('ArrowUp', 2, 10, 5)).toBe(1);
    expect(nextRowIndex('ArrowUp', 0, 10, 5)).toBe(0);
    expect(nextRowIndex('ArrowDown', 9, 10, 5)).toBe(9);
  });

  it('jumps a page and to the first and last loaded row', () => {
    expect(nextRowIndex('PageDown', 2, 10, 5)).toBe(7);
    expect(nextRowIndex('PageDown', 8, 10, 5)).toBe(9);
    expect(nextRowIndex('PageUp', 3, 10, 5)).toBe(0);
    expect(nextRowIndex('Home', 6, 10, 5)).toBe(0);
    expect(nextRowIndex('End', 1, 10, 5)).toBe(9);
  });

  it('ignores other keys and empty lists', () => {
    expect(nextRowIndex('a', 2, 10, 5)).toBeNull();
    expect(nextRowIndex('ArrowDown', 0, 0, 5)).toBeNull();
  });
});

describe('resolveCursor', () => {
  const rows = ['a', 'b', 'c', 'd'].map((id) => ({ id }));

  it('finds the cursor event wherever it moved', () => {
    expect(resolveCursor(rows, 'c', 0)).toEqual({ index: 2, fallback: false });
    // Live tail prepended two rows: same event, new index.
    expect(resolveCursor([{ id: 'x' }, { id: 'y' }, ...rows], 'c', 2)).toEqual({ index: 4, fallback: false });
  });

  it('uses the first row while there is no cursor', () => {
    expect(resolveCursor(rows, null, 0)).toEqual({ index: 0, fallback: false });
    expect(resolveCursor(rows, undefined, 3)).toEqual({ index: 3, fallback: false });
  });

  it('falls back to the row now at its last index when its event is gone, clamped to the list', () => {
    expect(resolveCursor(rows, 'gone', 1)).toEqual({ index: 1, fallback: true });
    expect(resolveCursor(rows, 'gone', 9)).toEqual({ index: 3, fallback: true });
  });

  it('has no tab stop without rows', () => {
    expect(resolveCursor([], 'a', 2)).toEqual({ index: -1, fallback: false });
  });
});

describe('prependedCount', () => {
  const rows = ['a', 'b', 'c'].map((id) => ({ id }));
  it('counts the rows a live batch put above the old first row', () => {
    expect(prependedCount('a', [{ id: 'n1' }, { id: 'n2' }, ...rows])).toBe(2);
  });
  it('is 0 when nothing was prepended, the list was replaced, or there was no list', () => {
    expect(prependedCount('a', rows)).toBe(0);
    expect(prependedCount('a', [...rows, { id: 'more' }])).toBe(0);
    expect(prependedCount('gone', rows)).toBe(0);
    expect(prependedCount(undefined, rows)).toBe(0);
  });
});

describe('anchorShift', () => {
  const live = [{ id: 'l0' }, { id: 'l1' }, { id: 'l2' }];
  const paged = [{ id: 'p0' }, { id: 'p1' }];
  // A capped tail: two new rows on top, its two oldest dropped.
  const next = [{ id: 'n0' }, { id: 'n1' }, { id: 'l0' }, ...paged];
  it('follows a row of the live tail down by the batch size', () => {
    expect(anchorShift([...live, ...paged], next, 0, 2)).toBe(2);
  });
  it('is 0 for a paged row once the capped tail drops as many rows as it adds', () => {
    expect(anchorShift([...live, ...paged], next, 4, 2)).toBe(0);
  });
  it('falls back when the anchor row is gone or out of range', () => {
    expect(anchorShift([...live, ...paged], next, 1, 2)).toBe(2);
    expect(anchorShift([...live, ...paged], next, 99, 2)).toBe(2);
  });
});

describe('isReplaced', () => {
  const rows = ['a', 'b', 'c'].map((id) => ({ id }));
  it('is true for a new result set: the old first row is gone', () => {
    expect(isReplaced('x', rows)).toBe(true);
  });
  it('is false for a prepend, a removal below the first row, a refetch that keeps it, or no previous list', () => {
    expect(isReplaced('a', [{ id: 'n1' }, ...rows])).toBe(false);
    expect(isReplaced('a', [rows[0] as { id: string }, rows[2] as { id: string }])).toBe(false);
    expect(isReplaced('b', rows)).toBe(false);
    expect(isReplaced(undefined, rows)).toBe(false);
    expect(isReplaced('x', [])).toBe(false);
  });
});

describe('row label attribution (#333)', () => {
  it('matches a whole name only: "Jo" is not named by "Job finished"', () => {
    expect(namesWhole('Job finished', 'Jo')).toBe(false);
    expect(namesWhole('Jo cancelled booking 42', 'Jo')).toBe(true);
    expect(namesWhole('Booking 42 cancelled by jo', 'Jo')).toBe(true);
    expect(namesWhole('Sent to lina@example.invalid', 'lina@example.invalid')).toBe(true);
    expect(namesWhole('Anything', '')).toBe(false);
  });
  it("never takes a longer address or an Arabic name with a mark for the actor's own", () => {
    expect(namesWhole('Sent to lia@example.org.uk', 'lia@example.org')).toBe(false);
    expect(namesWhole('Sent to lia@example.org.', 'lia@example.org')).toBe(true);
    expect(namesWhole('حجز عليّان', 'علي')).toBe(false);
    expect(namesWhole('حجز علي اليوم', 'علي')).toBe(true);
    expect(namesWhole('Booked by Ana-Maria', 'Ana')).toBe(false);
  });
  it(`keeps "while acting as Lina" when a worker is the sentence's subject and Lina is only its object`, () => {
    const lina = { type: 'user', id: 'usr_42', name: 'Lina', email: '' };
    const label = eventRowLabel(
      event({
        action: 'user.updated',
        description: '',
        actor: lina,
        impersonator: { id: 'agt_sam', name: 'Sam' },
        executor: { type: 'worker', id: 'wrk_1', name: 'Billing', jobId: '', attempt: 0 },
        targets: [{ type: 'user', id: 'usr_42', name: 'Lina' }],
      }),
    );
    expect(label).toMatch(/Sam/);
    expect(label).toMatch(/acting as Lina/);
  });
  it('adds "by Jo" to a producer description that only contains the name inside a word', () => {
    const label = eventRowLabel(event({ description: 'Job finished', actor: { type: 'user', id: 'u1', name: 'Jo', email: '' } }));
    expect(label).toContain('by Jo');
  });
});

describe('insertedAbove (#201, #407)', () => {
  const before = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  it('counts new rows above an index, wherever they were placed', () => {
    const rows = [{ id: 'n1' }, { id: 'a' }, { id: 'late' }, { id: 'b' }, { id: 'c' }];
    expect(insertedAbove(before, rows, 3)).toBe(2);
    expect(insertedAbove(before, rows, 1)).toBe(1);
    expect(insertedAbove(before, rows, 0)).toBe(0);
    expect(insertedAbove(before, before, 3)).toBe(0);
  });
});
