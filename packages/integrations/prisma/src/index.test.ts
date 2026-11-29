import type { EventInput } from '@logbird/sdk';
import type { Audit } from '@logbird/sdk/integration';
import { expect, it, vi } from 'vitest';
import { type LogbirdPrismaOptions, logbirdPrisma, withPrismaAudit } from './index';

const txId = Symbol.for('prisma.client.transaction.id');
const failure = new Error('Boom');

function fixture(overrides: Partial<LogbirdPrismaOptions> = {}) {
  const events: EventInput[] = [];
  const findUnique = vi.fn(async (_args: unknown) => ({ id: 'b1', room: 'r1', note: 'private', secret: 'secret' }));
  const booking = { fields: { id: {}, room: {}, note: {}, secret: {} }, findUnique };
  const transactionBooking = { ...booking, findUnique: vi.fn(findUnique) };
  const tx = { booking: transactionBooking, [txId]: 'interactive' };
  type Hook = (params: object) => Promise<unknown>;
  type TransactionInput = ((client: typeof tx) => Promise<unknown>) | (() => Promise<unknown>)[];
  let hook: Hook | undefined;
  let rollback = false;
  const client = {
    booking,
    async $transaction(input: TransactionInput) {
      const result = Array.isArray(input) ? await Promise.all(input.map((run) => run())) : await input(tx);
      if (rollback) throw failure;
      return result;
    },
    $extends(extension: {
      query: { $allModels: { $allOperations: Hook } };
      client: { $transaction: (input: TransactionInput) => Promise<unknown> };
    }) {
      hook = extension.query.$allModels.$allOperations;
      return { ...this, ...extension.client };
    },
  };
  const options = {
    models: { Booking: { capture: 'full', fields: { exclude: ['secret'] } } },
    client: { track: (event: EventInput) => events.push(event) },
    ...overrides,
  } as LogbirdPrismaOptions;
  const extended = logbirdPrisma(options)(client);
  return {
    client: extended,
    events,
    findUnique,
    transactionBooking,
    rollback: () => {
      rollback = true;
    },
    write: (operation: string, result: unknown, params?: { tx?: unknown; missing?: boolean; model?: string; args?: object }) => {
      const query = vi.fn(async () => result);
      if (!hook) throw new Error('The client was not extended');
      return hook({
        model: params?.model ?? 'Booking',
        operation,
        args: params?.args ?? { where: { id: 'b1' }, data: { room: 'r2' } },
        query,
        ...(params?.missing ? {} : { __internalParams: { transaction: params?.tx } }),
      });
    },
  };
}

it('records only returned scalar fields, honours exclusions and serializes Prisma values', async () => {
  const { events, write } = fixture();
  const row = { id: 'b1', room: 123n, note: new Date('2026-01-01Z'), secret: 'skip', related: { private: true } };
  expect(await write('create', row)).toBe(row);
  expect(events[0]).toMatchObject({
    action: 'booking.created',
    targets: [{ type: 'Booking', id: 'b1' }],
    changes: [
      { field: 'id', after: 'b1' },
      { field: 'room', after: '123' },
      { field: 'note', after: '2026-01-01T00:00:00.000Z' },
    ],
  });
});

it('uses the same transaction for before reads and emits only after it commits', async () => {
  const { events, client, write, findUnique, transactionBooking } = fixture({ readBefore: true });
  await client.$transaction(async () => {
    await write('update', { id: 'b1', room: 'r2', note: 'private' }, { tx: { kind: 'itx', id: 'interactive' } });
    expect(events).toHaveLength(0);
  });
  expect(findUnique).toHaveBeenCalledOnce();
  expect(transactionBooking.findUnique).toHaveBeenCalledWith({
    where: { id: 'b1' },
    select: { id: true, room: true, note: true },
  });
  expect(events[0]?.changes).toEqual([{ field: 'room', before: 'r1', after: 'r2' }]);
});

it('discards failed transactions while emitting independent writes immediately', async () => {
  const { client, events, write, rollback } = fixture();
  rollback();
  await expect(
    client.$transaction(async () => {
      await write('create', { id: 'rollback' }, { tx: { kind: 'itx', id: 'interactive' } });
      await write('create', { id: 'independent' });
      expect(events).toHaveLength(1);
    }),
  ).rejects.toBe(failure);
  expect(events.map((event) => event.targets?.[0]?.id)).toEqual(['independent']);
});

it('publishes a committed array in statement order and drops a failed array', async () => {
  const { client, events, write, rollback } = fixture();
  const batch = (id: number) => [
    async () => {
      await Promise.resolve();
      return write('create', { id: 'first' }, { tx: { kind: 'batch', id, index: 0 } });
    },
    async () => write('create', { id: 'second' }, { tx: { kind: 'batch', id, index: 1 } }),
  ];
  await client.$transaction(batch(1));
  rollback();
  await expect(client.$transaction(batch(2))).rejects.toBe(failure);
  expect(events.map((event) => event.targets?.[0]?.id)).toEqual(['first', 'second']);
});

it('marks transactions with unavailable commit metadata and never before-reads on a root client for them', async () => {
  const { events, write, findUnique } = fixture({ readBefore: true });
  await write('update', { id: 'b1', room: 'r2' }, { missing: true });
  await write('update', { id: 'b1', room: 'r2' }, { tx: { kind: 'itx', id: 'unknown' } });
  expect(events).toHaveLength(2);
  expect(events.every(({ metadata }) => metadata?.transaction === 'uncommitted-unknown')).toBe(true);
  expect(findUnique).not.toHaveBeenCalled();
});

it('offers strict or best-effort transaction before reads', async () => {
  for (const readBefore of [true, 'best-effort'] as const) {
    const onError = vi.fn(() => {
      throw new Error('diagnostic');
    });
    const { events, client, write, transactionBooking } = fixture({ readBefore, onError });
    transactionBooking.findUnique.mockRejectedValueOnce(failure);
    const request = client.$transaction(async () => write('update', { id: 'b1', room: 'r2' }, { tx: { kind: 'itx', id: 'interactive' } }));
    if (readBefore === true) {
      await expect(request).rejects.toBe(failure);
      expect(events).toHaveLength(0);
    } else {
      await expect(request).resolves.toEqual({ id: 'b1', room: 'r2' });
      expect(events[0]?.changes).toEqual([{ field: 'room', after: 'r2' }]);
    }
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
  }
});

it('emits names-only delete and update changes with explicit compound keys', async () => {
  const { events, write } = fixture({
    models: { Booking: { capture: 'full', primaryKey: ['id', 'room'], fields: { include: ['note'], values: 'names-only' } } },
  });
  await write('update', { id: 'b1', room: 'r1', note: 'private' }, { args: { data: { note: 'private' } } });
  await write('delete', { id: 'b1', room: 'r1', note: 'private' });
  const expected = [[{ field: 'note' }], [{ type: 'Booking', id: '["b1","r1"]' }]];
  expect(events.map(({ changes: captured, targets }) => [captured, targets])).toEqual([expected, expected]);
});

it('summarizes bulk writes and keeps unknown models out of the event stream', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const { events, write } = fixture({ models: { Booking: { capture: 'summary' }, Room: { capture: 'skip' } } });
    await write('createMany', { count: 3 }, { args: { data: [{ note: 'private' }] } });
    await write('updateMany', { count: 0 });
    await write('create', { id: 'b1', note: 'private' });
    await write('create', { id: 'r1' }, { model: 'Room' });
    await write('create', { id: 'g1' }, { model: 'Guest' });
    await write('create', { id: 'g2' }, { model: 'Guest' });
    expect(warn).toHaveBeenCalledOnce();
    expect(events).toHaveLength(2);
    expect(events[0]?.metadata).toEqual({ model: 'Booking', operation: 'createMany', count: 3 });
    expect(events[0]?.targets).toBeUndefined();
    expect(events[1]?.changes).toBeUndefined();
  } finally {
    warn.mockRestore();
  }
});

it('isolates simultaneous request scopes and applies the system fallback outside of them', async () => {
  const { events, write } = fixture({ systemActor: { id: 'clock', type: 'system' }, tenant: () => ({ id: 'hotel' }) });
  const audit = Object.assign(
    vi.fn(() => 'audit-id'),
    { carrier: vi.fn(), pending: vi.fn() },
  ) satisfies Audit;
  const lazyWrite: PromiseLike<unknown> = {
    // biome-ignore lint/suspicious/noThenProperty: Prisma promises start work only when observed.
    then: (resolve, reject) => write('create', { id: 'scoped' }).then(resolve, reject),
  };
  await Promise.all([withPrismaAudit(audit, () => lazyWrite, { parentEventId: 'parent' }), write('create', { id: 'system' })]);
  expect(audit).toHaveBeenCalledWith(
    'booking.created',
    expect.objectContaining({ context: { parentEventId: 'parent' }, tenant: { id: 'hotel' }, targets: [{ type: 'Booking', id: 'scoped' }] }),
  );
  expect(events[0]).toMatchObject({ actor: { id: 'clock' }, tenant: { id: 'hotel' }, targets: [{ type: 'Booking', id: 'system' }] });
});

it('keeps a released Prisma 7 savepoint in the parent buffer', async () => {
  const { client, events, write, rollback } = fixture();
  await expect(
    client.$transaction(async () => {
      await client.$transaction(async () => {
        await write('create', { id: 'savepoint' }, { tx: { kind: 'itx', id: 'interactive' } });
      });
      expect(events).toHaveLength(0);
      rollback();
    }),
  ).rejects.toBe(failure);
  expect(events).toHaveLength(0);
});

it('reports capture failures without denying success or altering the result', async () => {
  const onError = vi.fn();
  const { write, events } = fixture({
    onError,
    client: {
      track: () => {
        throw failure;
      },
    },
  });
  const result = { id: 'b1' };
  expect(await write('create', result)).toBe(result);
  expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
  expect(await write('create', { room: 'r1' })).toEqual({ room: 'r1' });
  expect(onError).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining('primary key') }));
  expect(events).toHaveLength(0);
});
