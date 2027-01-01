import { AsyncResource } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import type { EventInput } from '@logbird/sdk';
import type { Audit } from '@logbird/sdk/integration';
import { expect, it, vi } from 'vitest';
import { type LogbirdPrismaOptions, logbirdPrisma, withPrismaAudit } from './index';

const txId = Symbol.for('prisma.client.transaction.id');
const failure = new Error('Boom');
/** What every change of a write to one known record states. */
const stated = (id: string, state: 'committed' | 'unknown' = 'committed') => ({ record: { type: 'Booking', id }, commit: { state } });

function fixture(overrides: Partial<LogbirdPrismaOptions> = {}) {
  const events: EventInput[] = [];
  const findUnique = vi.fn(async (_args: unknown): Promise<Record<string, unknown> | null> => ({
    id: 'b1',
    room: 'r1',
    note: 'private',
    secret: 'secret',
  }));
  // Prisma's fields proxy reports a descriptor even for absent names. Only ownKeys enumerates the model.
  const fields = new Proxy(
    { id: {}, room: {}, note: {}, secret: {} },
    {
      getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true }),
    },
  );
  const booking = { name: 'Booking', fields, findUnique };
  const transactionBooking = { ...booking, findUnique: vi.fn(findUnique) };
  const tx = { booking: transactionBooking, [txId]: 'interactive' };
  type Hook = (params: object) => Promise<unknown>;
  type TransactionInput = ((client: typeof tx) => Promise<unknown>) | (() => Promise<unknown>)[];
  let hook: Hook | undefined;
  let rollback = false;
  const client = {
    booking,
    roomNight: { name: 'RoomNight', fields: { id: {} } },
    room: { name: 'Room', fields: { id: {} } },
    _executeRequest(params: { args: unknown; run: () => Promise<unknown> }) {
      return params.run();
    },
    _request(input: object) {
      if (!hook) throw new Error('The client was not extended');
      return hook(input);
    },
    async $transaction(input: TransactionInput) {
      const result = Array.isArray(input) ? await Promise.all(input.map((run) => run())) : await input(tx);
      if (rollback) throw failure;
      return result;
    },
    $extends(extension: { query: { $allOperations: Hook }; client: { $transaction: (input: TransactionInput) => Promise<unknown> } }) {
      hook = extension.query.$allOperations;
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
    tx,
    transactionBooking,
    rollback: () => {
      rollback = true;
    },
    write: (
      operation: string,
      result: unknown,
      params?: {
        tx?: unknown;
        missing?: boolean;
        model?: string;
        args?: object;
        internals?: PropertyDescriptor;
        query?: () => Promise<unknown>;
        fallback?: boolean;
      },
    ) => {
      const query = vi.fn(async () => result);
      const args = params?.args ?? { where: { id: 'b1' }, data: { room: 'r2' } };
      const input = {
        model: params?.model ?? 'Booking',
        operation,
        args,
        query: () => extended._executeRequest({ args, run: params?.query ?? query }),
        ...(params?.missing ? {} : { __internalParams: { transaction: params?.tx } }),
      };
      if (params?.internals) Object.defineProperty(input, '__internalParams', params.internals);
      return params?.fallback && hook ? hook(input) : extended._request(input);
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

it('uses lowercase snake_case for default action names', async () => {
  const { events, write } = fixture({
    models: { Booking: { capture: 'summary' }, RoomNight: { capture: 'summary' } },
  });
  await write('create', { id: 'b1' });
  await write('create', { id: 'rn1' }, { model: 'RoomNight' });
  expect(events.map(({ action }) => action)).toEqual(['booking.created', 'room_night.created']);
  expect(events[1]?.targets).toEqual([{ type: 'RoomNight', id: 'rn1' }]);
});

it('passes the original model, verb and operation to custom action naming', async () => {
  const action = vi.fn().mockReturnValue('reservations.added');
  const { events, write } = fixture({ action, models: { RoomNight: { capture: 'summary' } } });
  await write('create', { id: 'rn1' }, { model: 'RoomNight' });
  expect(action).toHaveBeenCalledExactlyOnceWith('RoomNight', 'created', 'create');
  expect(events[0]?.action).toBe('reservations.added');
});

it('rejects field policies that explicitly exclude or mask any primary-key component', () => {
  const client = { track: vi.fn() };
  expect(() => logbirdPrisma({ client, models: { Booking: { capture: 'full', fields: { exclude: ['id'] } } } })).toThrow(/primary key.*id/i);
  expect(() => logbirdPrisma({ client, defaultCapture: { capture: 'full', fields: { values: 'names-only' } }, models: {} })).toThrow(
    /primary key.*id/i,
  );
  expect(() =>
    logbirdPrisma({
      client,
      models: { Booking: { capture: 'full', primaryKey: ['room', 'tenant'], fields: { include: ['tenant'], values: 'names-only' } } },
    }),
  ).toThrow(/primary key.*tenant/i);
});

it('preserves the projection and uses only reliable fallback identities', async () => {
  const { events, write } = fixture();
  const projected = { room: 'r2' };
  expect(await write('create', projected, { args: { data: { room: 'r2', id: 'provided' }, select: { room: true } } })).toBe(projected);
  expect(await write('update', projected, { args: { where: { id: 'selected' }, data: { room: 'r2' }, select: { room: true } } })).toBe(projected);
  await write('update', projected, { args: { where: { id: 'old' }, data: { id: { set: 'new' } } } });
  await write('delete', projected, { args: { where: { email: 'alternate@example.test' } } });
  expect(events.map(({ targets, metadata }) => [targets?.[0]?.id, metadata?.target])).toEqual([
    ['provided', undefined],
    ['selected', undefined],
    [undefined, 'unknown'],
    [undefined, 'unknown'],
  ]);
});

it('rejects missing models, unknown scalar fields and invalid keys during installation', () => {
  expect(() => fixture({ models: { Bookin: { capture: 'full' } } })).toThrow(/Bookin/);
  expect(() => fixture({ models: { Booking: { capture: 'summary', primaryKey: ['id', 'rom'] } } })).toThrow(/Booking.*rom/);
  for (const fields of [{ include: ['rom'] }, { exclude: ['rom'] }]) {
    expect(() => fixture({ models: { Booking: { capture: 'full', fields } } })).toThrow(/Booking.*rom/);
  }
  for (const primaryKey of [[], ['id', 'id']]) {
    expect(() => fixture({ models: { Booking: { capture: 'summary', primaryKey } } })).toThrow(/Booking.*primary key/i);
  }
});

it('skips unused before reads but still distinguishes summary upsert branches', async () => {
  const { write, findUnique } = fixture({ readBefore: true });
  await write('delete', { id: 'b1', note: 'private' });
  expect(findUnique).not.toHaveBeenCalled();
  const summary = fixture({ readBefore: true, models: { Booking: { capture: 'summary' } } });
  await summary.write('update', { id: 'b1' });
  await summary.write('delete', { id: 'b1' });
  expect(summary.findUnique).not.toHaveBeenCalled();
  summary.findUnique.mockResolvedValueOnce(null);
  await summary.write('upsert', { id: 'b1' });
  expect(summary.findUnique).toHaveBeenCalledExactlyOnceWith({ where: { id: 'b1' }, select: { id: true } });
  expect(summary.events.at(-1)?.action).toBe('booking.created');
});

it('applies a shared field policy only to the columns a model has', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const { events, write } = fixture({
      models: {},
      defaultCapture: { capture: 'full', fields: { include: ['room', 'area'], exclude: ['passwordHash'] } },
    });
    await write('create', { id: 'b1', room: 'r2', secret: 'private' });
    expect(events).toMatchObject([{ changes: [{ field: 'room', after: 'r2' }] }]);
  } finally {
    warn.mockRestore();
  }
});

it('keeps invalid default fields out of strict transaction reads on unclassified models', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const onError = vi.fn();
  try {
    const { client, events, findUnique, write } = fixture({
      models: {},
      defaultCapture: { capture: 'full', primaryKey: 'missing' },
      readBefore: true,
      onError,
    });
    const row = { id: 'b1' };
    await expect(client.$transaction(() => write('update', row, { tx: { kind: 'itx', id: 'interactive' } }))).resolves.toBe(row);
    expect(findUnique).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringMatching(/Booking.*missing/) }));
    expect(events).toMatchObject([{ metadata: { target: 'unknown' } }]);
  } finally {
    warn.mockRestore();
  }
});

it('omits speculative upsert changes until a before read identifies the branch', async () => {
  const row = { id: 'b1', room: 'r2' };
  const args = { where: { id: 'b1' }, create: row, update: { room: 'r3' } };
  const unknown = fixture();
  await unknown.write('upsert', row, { args });
  expect(unknown.events[0]).toMatchObject({ action: 'booking.updated', metadata: { upsertBranch: 'unknown' }, targets: [{ id: 'b1' }] });
  expect(unknown.events[0]?.changes).toBeUndefined();
  const known = fixture({ readBefore: true });
  known.findUnique.mockResolvedValueOnce(null);
  await known.write('upsert', row, { args });
  await known.write('upsert', { ...row, room: 'r3' }, { args });
  expect(known.events[0]).toMatchObject({
    action: 'booking.created',
    changes: [
      { field: 'id', after: 'b1' },
      { field: 'room', after: 'r2' },
    ],
  });
  expect(known.events[1]).toMatchObject({ action: 'booking.updated', changes: [{ field: 'room', before: 'r1', after: 'r3' }] });
});

it('compares names-only values without serializing them', async () => {
  const toJSON = vi.fn(() => {
    throw failure;
  });
  const note = { toJSON, value: 'private' };
  const { events, findUnique, write } = fixture({
    readBefore: true,
    models: { Booking: { capture: 'full', fields: { include: ['note'], values: 'names-only' } } },
  });
  await write('create', { id: 'b1', note });
  findUnique.mockResolvedValueOnce({ id: 'b1', note: { ...note } });
  await write('update', { id: 'b1', note });
  await write('update', { id: 'b1', note });
  expect(toJSON).not.toHaveBeenCalled();
  const note1 = [{ field: 'note', ...stated('b1') }];
  expect(events.map((event) => event.changes)).toEqual([note1, undefined, note1]);
});

it('summarizes returning bulk operations and omits empty results and values', async () => {
  const { events, write } = fixture();
  const rows = [{ id: 'a', note: 'private' }, { id: 'b' }];
  expect(await write('createManyAndReturn', rows)).toBe(rows);
  await write('updateManyAndReturn', rows.slice(0, 1));
  await write('updateManyAndReturn', []);
  expect(events.map(({ action, metadata, targets, changes: fields }) => [action, metadata?.count, targets, fields])).toEqual([
    ['booking.created', 2, undefined, undefined],
    ['booking.updated', 1, undefined, undefined],
  ]);
});

it('executes once with uncertain attribution when private reads fail', async () => {
  const { client, events, findUnique, tx, write } = fixture({ readBefore: true });
  const query = vi.fn(async () => ({ id: 'b1' }));
  await write('update', undefined, { query, internals: { value: 42 } });
  await write('update', undefined, {
    query,
    internals: {
      get: () => {
        throw failure;
      },
    },
  });
  Object.defineProperty(tx, txId, {
    get: () => {
      throw failure;
    },
  });
  await client.$transaction(async () => write('update', undefined, { query, tx: { kind: 'itx', id: 'interactive' } }));
  expect(query).toHaveBeenCalledTimes(3);
  expect(findUnique).not.toHaveBeenCalled();
  expect(events.map(({ outcome, metadata }) => [outcome, metadata?.transaction])).toEqual([
    ['unknown', 'uncommitted-unknown'],
    ['unknown', 'uncommitted-unknown'],
    ['unknown', 'uncommitted-unknown'],
  ]);
});

it('executes a skipped write even when warning and error diagnostics throw', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
    throw failure;
  });
  const onError = vi.fn(() => {
    throw failure;
  });
  try {
    const { events, write } = fixture({ onError });
    const query = vi.fn(async () => ({ id: 'g1' }));
    await expect(write('create', undefined, { model: 'Guest', query })).resolves.toEqual({ id: 'g1' });
    expect(query).toHaveBeenCalledOnce();
    expect(events).toHaveLength(0);
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
  } finally {
    warn.mockRestore();
  }
});

it('observes asynchronous sink rejection without awaiting it on the write', async () => {
  const onError = vi.fn();
  let rejectSink: ((error: Error) => void) | undefined;
  const { write } = fixture({
    onError,
    client: {
      track: () => ({
        // Detect observation without creating an unhandled rejection in the red test.
        then: (_resolve: unknown, reject: (error: Error) => void) => {
          rejectSink = reject;
        },
      }),
    },
  });
  await expect(write('create', { id: 'b1' })).resolves.toEqual({ id: 'b1' });
  expect(rejectSink).toBeTypeOf('function');
  expect(onError).not.toHaveBeenCalled();
  rejectSink?.(failure);
  await Promise.resolve();
  expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
});

it('documents unknown outcomes and matching registry or release packages', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const guide = readFileSync(new URL('../../../../docs/integrating-a-backend.md', import.meta.url), 'utf8');
  expect(readme).toMatch(/caught statement error[\s\S]*raw transaction control[\s\S]*post-query hook/i);
  expect(readme).toMatch(/outcome: 'unknown'/);
  expect(readme).toMatch(/npm install --save-exact @logbird\/prisma@(\S+) @logbird\/sdk@\1\n/);
  expect(guide).toContain('`@logbird/prisma`');
  expect(guide).toContain('logbird-prisma-X.Y.Z.tgz');
  expect(guide).toContain("outcome: 'unknown'");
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
  expect(events[0]?.changes).toEqual([{ field: 'room', before: 'r1', after: 'r2', ...stated('b1') }]);
});

it('discards failed transactions while emitting independent writes immediately', async () => {
  const { client, events, write } = fixture();
  await expect(
    client.$transaction(async () => {
      await write('create', { id: 'rollback' }, { tx: { kind: 'itx', id: 'interactive' } });
      await write('create', { id: 'independent' });
      expect(events).toHaveLength(1);
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(events.map((event) => event.targets?.[0]?.id)).toEqual(['independent']);
});

it('recovers an interactive transaction across an older AsyncResource only for the owning client', async () => {
  const resource = new AsyncResource('queue');
  const first = fixture({ readBefore: true });
  const second = fixture({ readBefore: true });
  const tx = { kind: 'itx', id: 'interactive' };
  try {
    await expect(
      first.client.$transaction(async () => {
        await second.client.$transaction(async () => {
          await resource.runInAsyncScope(() => first.write('update', { id: 'b1', room: 'r2' }, { tx }));
          await resource.runInAsyncScope(() => second.write('create', { id: 'commit' }, { tx }));
          expect(first.events).toHaveLength(0);
          expect(second.events).toHaveLength(0);
        });
        expect(second.events).toMatchObject([{ outcome: 'success', targets: [{ id: 'commit' }] }]);
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(first.events).toHaveLength(0);
    expect(first.transactionBooking.findUnique).toHaveBeenCalledOnce();
    await resource.runInAsyncScope(() => first.write('update', { id: 'late' }, { tx }));
    expect(first.events).toMatchObject([{ outcome: 'unknown' }]);
    expect(first.transactionBooking.findUnique).toHaveBeenCalledOnce();
  } finally {
    resource.emitDestroy();
  }
});

it('publishes a committed array in order and marks observed rows uncertain if the array rejects', async () => {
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
  expect(events.map((event) => [event.targets?.[0]?.id, event.outcome])).toEqual([
    ['first', 'success'],
    ['second', 'success'],
    ['first', 'unknown'],
    ['second', 'unknown'],
  ]);
});

it('refuses to guess between concurrent frames with the same transaction ID outside their scopes', async () => {
  const { client, events, write, findUnique } = fixture({ readBefore: true });
  const resource = new AsyncResource('queue');
  try {
    const run = () =>
      client.$transaction(async () => {
        await Promise.resolve();
        return resource.runInAsyncScope(() => write('update', { id: 'b1' }, { tx: { kind: 'itx', id: 'interactive' } }));
      });
    await Promise.all([run(), run()]);
    expect(findUnique).not.toHaveBeenCalled();
    expect(events.map(({ outcome }) => outcome)).toEqual(['unknown', 'unknown']);
  } finally {
    resource.emitDestroy();
  }
});

it('marks transactions with unavailable commit metadata and never before-reads on a root client for them', async () => {
  const { events, write, findUnique } = fixture({ readBefore: true });
  await write('update', { id: 'b1', room: 'r2' }, { missing: true });
  await write('update', { id: 'b1', room: 'r2' }, { tx: { kind: 'itx', id: 'unknown' } });
  expect(events).toHaveLength(2);
  expect(events.every(({ metadata }) => metadata?.transaction === 'uncommitted-unknown')).toBe(true);
  expect(findUnique).not.toHaveBeenCalled();
});

it('retains resolved query results in a rejected batch when the engine observer is unavailable', async () => {
  const { client, events, write, rollback } = fixture();
  rollback();
  await expect(
    client.$transaction([() => write('create', { id: 'fallback' }, { tx: { kind: 'batch', id: 1, index: 0 }, fallback: true })]),
  ).rejects.toBe(failure);
  expect(events).toMatchObject([{ targets: [{ id: 'fallback' }], outcome: 'unknown', metadata: { transaction: 'uncommitted-unknown' } }]);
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
      expect(events[0]?.changes).toEqual([{ field: 'room', after: 'r2', ...stated('b1', 'unknown') }]);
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
  const expected = [[{ field: 'note', ...stated('["b1","r1"]') }], [{ type: 'Booking', id: '["b1","r1"]' }]];
  expect(events.map(({ changes: captured, targets }) => [captured, targets])).toEqual([expected, expected]);
});

it('states no record when the key is unknown, and still says what is known of the commit', async () => {
  const { events, write } = fixture();
  await write('update', { room: 'r2' }, { args: { where: { email: 'guest@example.test' }, data: { room: 'r2' } } });
  // A key the write itself may have changed names no record either.
  await write('update', { room: 'r2' }, { args: { where: { id: 'old' }, data: { id: { set: 'new' }, room: 'r2' } } });
  for (const event of events) {
    expect(event.targets).toBeUndefined();
    expect(event.changes).toEqual([{ field: 'room', after: 'r2', commit: { state: 'committed' } }]);
  }
  expect(events).toHaveLength(2);
});

it('states a version only from the configured column of the row the write returned', async () => {
  const { events, write } = fixture({
    readBefore: true,
    models: { Booking: { capture: 'full', version: 'note', fields: { include: ['room'] } } },
  });
  await write('update', { id: 'b1', room: 'r2', note: 7n });
  // The before read holds a version ("private"), but it is not the version of this change.
  await write('update', { id: 'b1', room: 'r3' });
  await write('update', { id: 'b1', room: 'r4', note: new Date(0) });
  await write('delete', { id: 'b1', room: 'r4', note: 8 });
  expect(events.map((event) => event.changes?.map(({ record }) => record))).toEqual([
    [{ type: 'Booking', id: 'b1', version: '7' }],
    [{ type: 'Booking', id: 'b1' }],
    [{ type: 'Booking', id: 'b1' }],
    [{ type: 'Booking', id: 'b1' }],
  ]);
});

it('refuses a version column that does not exist, or that the field policy hides', () => {
  expect(() => fixture({ models: { Booking: { capture: 'full', version: 'revision' } } })).toThrow(/Booking.*revision/);
  expect(() => fixture({ models: { Booking: { capture: 'full', version: 'note', fields: { exclude: ['note'] } } } })).toThrow(
    /version column "note"/,
  );
});

it('states a commit as unknown when its transaction never settled as committed', async () => {
  const { client, events, write, rollback } = fixture();
  rollback();
  // The callback returned, then COMMIT failed or lost its answer.
  await expect(client.$transaction(async () => write('update', { id: 'b1', room: 'r2' }, { tx: { kind: 'itx', id: 'interactive' } }))).rejects.toBe(
    failure,
  );
  await write('update', { id: 'b2', room: 'r2' }, { missing: true });
  expect(events.map((event) => event.changes)).toEqual([
    [{ field: 'room', after: 'r2', ...stated('b1', 'unknown') }],
    [{ field: 'room', after: 'r2', ...stated('b2', 'unknown') }],
  ]);
});

it('stops calling root writes committed once raw SQL opened a transaction on the client', async () => {
  const { events, write } = fixture();
  const raw = (text: string) => write('$executeRaw', 0, { model: '', args: { text } });
  await raw("SELECT CASE WHEN true THEN 'begin' END");
  await raw('DO $$ BEGIN PERFORM 1; END $$');
  await write('create', { id: 'before' });
  await raw('/* fictional */ BEGIN');
  await write('create', { id: 'after' });
  expect(events.map((event) => [event.outcome, event.changes?.[0]?.commit])).toEqual([
    ['success', { state: 'committed' }],
    ['unknown', { state: 'unknown' }],
  ]);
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
    { carrier: vi.fn(), pending: vi.fn(), set: vi.fn() },
  ) satisfies Audit;
  const lazyWrite: PromiseLike<unknown> = {
    // Prisma promises start work only when observed.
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
  const { client, events, write } = fixture();
  await expect(
    client.$transaction(async () => {
      await client.$transaction(async () => {
        await write('create', { id: 'savepoint' }, { tx: { kind: 'itx', id: 'interactive' } });
      });
      expect(events).toHaveLength(0);
      throw failure;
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
  expect(onError).toHaveBeenCalledTimes(2);
  expect(events).toHaveLength(0);
});
