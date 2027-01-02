# Logbird transactional outbox

Store an audit event in the same PostgreSQL transaction as the change it describes, then deliver it to Logbird from a
worker. If the transaction commits, the event exists and is retried until Logbird answers for it. If it rolls back,
there is no event. Works with node-postgres and with Prisma 6 and 7.

Use it when losing an event in a crash is not acceptable. Otherwise the [SDK](../../sdk/README.md) alone is simpler.

## Install

```sh
npm install --save-exact @logbird/outbox@0.7.1 @logbird/sdk@0.7.1
# or
pnpm add --save-exact @logbird/outbox@0.7.1 @logbird/sdk@0.7.1
```

Keep both packages on the same version. You can also use the [GitHub Release tarballs](https://github.com/joodlab/logbird/blob/master/docs/integrating-a-backend.md#install-from-tarballs).
It needs Node 20 or later and is an ES module. `bullmq` (6.7.14 or later in 6.x) is an
optional peer. Install it only if you use `@logbird/outbox/bullmq`, together with `ioredis`, which BullMQ 6 needs for
connection options and does not install itself.

## Set up the table

The library never changes your schema. Print the SQL and add it to your migrations:

```sh
node -e "import('@logbird/outbox').then((o) => console.log(o.outboxSchemaSql()))"
```

In a Logbird checkout, run it from `packages/integrations/outbox` with `node --import tsx`.

Pass a name, optionally with a schema, for another table: `outboxSchemaSql('audit.logbird_outbox')`, with the same
`table` option in `createOutbox`.

With Prisma Migrate, also declare the table as external. Otherwise the next `prisma migrate dev` drops it, because it is
not in `schema.prisma`:

```ts
// prisma.config.ts
export default defineConfig({
  // …
  experimental: { externalTables: true },
  tables: { external: ['public.logbird_outbox'] },
});
```

## Store events

```ts
import { createOutbox } from '@logbird/outbox';

export const outbox = createOutbox({
  db: prisma, // or a pg Pool
  name: 'bookings',
  endpoint: process.env.LOGBIRD_ENDPOINT,
  apiKey: process.env.LOGBIRD_INGEST_KEY,
});

await prisma.$transaction(async (tx) => {
  await tx.booking.update({ where: { id }, data: { status: 'confirmed' } });
  await outbox.enqueue(tx, {
    action: 'booking.confirmed',
    actor: { type: 'user', id: user.id },
    targets: [{ type: 'booking', id }],
  });
});
```

With node-postgres, pass the client that ran `BEGIN`. `enqueue` throws `transaction_required` for a pool, a Prisma root
client or an idle `pg` client. For an event with no business write, such as a denied request, use
`enqueueStandalone(event)`.

`enqueue` fixes the id, time and redacted JSON of the event. Those bytes are what every attempt sends. It throws, and so
fails your transaction, for:

- an event over 256 KB, without an `action`, or with an id Logbird refuses;
- an id already used with different content. When you choose the id yourself, set `occurredAt` too, or a repeated
  `enqueue` differs by its time.

The outbox does not run the SDK's `beforeSend`. `@logbird/prisma` captures model writes separately and still delivers from
memory. Skip a model there if you store its events here, or both will be recorded.

### Request identity and commit evidence

`enqueue` does not know the request. `transactionAudit` adds its actor, tenant and correlation ids, from the carrier of
any SDK `audit` function:

```ts
const carrier = await audit.carrier();
await prisma.$transaction(async (tx) => {
  const record = transactionAudit(outbox, tx, carrier);
  const booking = await tx.booking.update({ where: { id }, data: { status: 'confirmed', revision: { increment: 1 } } });
  await record('booking.confirmed', {
    targets: [{ type: 'booking', id }],
    changes: [{ field: 'status', before: 'held', after: 'confirmed', record: { type: 'booking', id, version: booking.revision } }],
  });
});
```

It also adds `commit: { state: 'committed', id }` to every change that states none, with the id of the Postgres
transaction. This is written before the commit, but it can only be read after it: a rollback removes the event too. Pass
only changes that this transaction wrote. While Postgres still keeps the transaction's status,
`SELECT pg_xact_status('<id>'::xid8)` confirms it.

In a worker, pass the carrier the job was given and an `executor` with its `jobId` and `attempt`.

## Deliver them

With BullMQ, in a worker process:

```ts
import { startOutboxWorker } from '@logbird/outbox/bullmq';

const worker = await startOutboxWorker(outbox, {
  connection: { host: '127.0.0.1', port: 6379 },
  prefix: '{bookings}', // Dragonfly and Redis Cluster need the braces
  onError: (error) => console.error('Outbox worker', error.name),
});
// On shutdown. Waits for the request in progress.
await worker.close();
```

It drains every 5 seconds (`everyMs`). To deliver sooner, call `wake()` after a commit, on this object or on one from
`createOutboxWaker(options)` in another process. Jobs carry no events: if Redis loses everything, delivery is late and
nothing is lost.

Without BullMQ, call `outbox.drain()` from any scheduler. Several drains can run at once.

What happens to an event depends only on what Logbird said about it:

| Answer | Event |
| --- | --- |
| Named in `ids` | `delivered` |
| Named in `rejected` | `rejected`, with the code. Never retried on its own. |
| Pending in a `503`, or not checked by the server | Stays `pending`, retried after `Retry-After` |
| Timeout, lost connection, `429`, `5xx` | Stays `pending`, retried with backoff up to about five minutes |
| `401`, `403`, `404`, a redirect | Stays `pending` and is retried the same way. Health turns critical. |
| `413` for several events | Sent again in smaller requests |

An event whose requests keep failing with `400`, `403`, `422` or `500` is sent alone from the fourth attempt, so it cannot
hold back the others.

A pending event that was sent before may already be stored. Sending the same id and bytes again does not duplicate it.
If a process dies while sending, its events are free again after the lease (60 seconds by default) and are sent unchanged.

Delivery order is not guaranteed. Logbird orders history by `occurredAt`.

## Watch it

```ts
const health = await outbox.health();
```

`health()` returns the `logbird.capture-health.v1` report: plain JSON, declared in `packages/contracts/src/capture-health.ts`
for alerts and tools.

| Status | Reasons |
| --- | --- |
| `ok` | No known problem. A backlog younger than the threshold is `ok`. |
| `warning` | `backlog_delayed`: the oldest event waited 5 minutes |
| `critical` | `backlog_delayed` for 30 minutes, `drain_stalled` (events are due and nothing tried to send any for 5 minutes), `delivery_refused` (a bad key, endpoint or proxy limit), `events_rejected` |
| `no_data` | The table is empty, which looks the same as capture that never ran |

Change the ages with `health: { warnAfterSeconds, criticalAfterSeconds }`. The report also has the counts behind the status,
among them `interrupted` (a process died while sending) and `awaitingReceipt` (Logbird is still settling a write).

What the report cannot tell you:

- Whether your code calls `enqueue` everywhere it should.
- Whether delivered events are still in Logbird. `reconcile` checks that.
- Anything while the database is down. `health()` then throws. Treat an error, or a report with an old `checkedAt`, as
  unknown.

## Find and repair problems

```ts
await outbox.list({ state: 'rejected' }); // delivery state, without the content
await outbox.get(id); // one event, with the exact JSON that is sent
```

- `correct(id, event)` replaces a rejected event with a new one, linked through `context.parentEventId`. The original row
  stays as it was, marked with the new id.
- `requeue(ids)` sends settled events again with their original id and bytes, after the cause was fixed on the server.
- `dismiss(ids, reason)` records that rejected events will not reach Logbird, and stops the alarm.

`reconcile({ readKey })` reads delivered events back and compares their content:

```ts
let after: string | undefined;
do {
  const report = await outbox.reconcile({ readKey, after });
  if (report.missing.length) await outbox.requeue(report.missing);
  after = report.next ?? undefined;
} while (after);
```

It makes one read request per event and changes nothing itself. `expired` events are older than the project's retention
period, so leave those. `different` means Logbird holds other content under that id.

## Storage

Rows hold the redacted event. Delivered rows stay until you delete them, and only those can be reconciled:

```ts
await outbox.prune({ deliveredBefore: new Date(Date.now() - 30 * 86_400_000) });
```

`prune` deletes at most 10,000 rows a call, and never a pending or rejected one.

The process that enqueues needs `INSERT` and `SELECT` on the table. The worker also needs `UPDATE`, and `DELETE` to prune.

## Example and tests

[`examples/transactional-outbox`](../../../examples/transactional-outbox/README.md) runs the whole path with Prisma and
BullMQ. `pnpm --filter @logbird/outbox test` needs the local Postgres and Redis from the root `.env`; it uses its own
schema and queue prefix, and removes both. `test/prisma.mjs` runs against a generated Prisma 6 or 7 client, set up as in
[the Prisma adapter's tests](../prisma/test/README.md).
