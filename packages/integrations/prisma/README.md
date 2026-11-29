# Logbird for Prisma

Capture top-level model writes from a generated Prisma 6 or 7 client in Node.js.
Install `@logbird/prisma` and `@logbird/sdk` at the same version. If the packages
are unavailable on npm, use their matching [GitHub Release tarballs](../../../docs/integrating-a-backend.md#install-the-sdk).
Use a Node version supported by your Prisma client.

```ts
import { logbirdPrisma } from '@logbird/prisma';
import { Logbird } from '@logbird/sdk';

const client = new Logbird({
  endpoint: process.env.LOGBIRD_ENDPOINT!,
  apiKey: process.env.LOGBIRD_INGEST_KEY!,
});

// base is your generated PrismaClient, configured as usual.
const db = base.$extends(
  logbirdPrisma({
    client,
    systemActor: { type: 'system', id: 'booking-service' },
    models: {
      Booking: { capture: 'full', fields: { include: ['status', 'roomId'] } },
      Guest: { capture: 'full', fields: { include: ['note'], values: 'names-only' } },
      Room: { capture: 'summary' },
      Session: { capture: 'skip' },
    },
    onError: (error) => metrics.count('prisma.audit.capture_error', { kind: error.name }),
  }),
);
```

Classify each model explicitly. An unclassified model logs a warning once and uses
`defaultCapture`, which defaults to `{ capture: 'skip' }`. With `full`, start with
an allowlist of scalar fields. `exclude` takes precedence over `include`.
`values: 'names-only'` emits just the name of each captured field. A model
classified as `summary` emits its action and row target without field changes.
Target identifiers remain visible regardless of field filtering. The extension
uses `id` as the primary key by default. Configure `primaryKey` for other key names
or supply an array of keys for a compound key. Compound IDs are JSON arrays in
the configured order. BigInt IDs are decimal strings.

Single writes produce an action such as `booking.updated` and a target such as
`{ type: 'Booking', id: 'b1' }`. Set `action(model, verb, operation)` to supply
your own action names. Keep primary keys in `select` or outside `omit` on audited
writes. Without a returned primary key the integration reports a capture error
and the write still succeeds. Projections limit the fields available for capture.
`createMany`, `updateMany` and `deleteMany` produce one event with
`metadata.count` for a nonzero count. These events have no row targets or field
values. Nested writes, database cascades, raw SQL such as `$executeRaw`, and
`createManyAndReturn` or `updateManyAndReturn` are outside this coverage.

### Before values

By default, creates emit returned scalar values, updates emit returned values for
scalar fields named in `data`, and deletes use the deleted row as the before
snapshot. `readBefore: true` adds one `findUnique` before each update, upsert or
delete where a same-client read is available. Interactive transactions use their
transaction client. Bulk writes and array transactions have no before queries.
An update with a before snapshot emits the actual differences among the returned
fields. Snapshots can race with another writer at the database's default isolation
level. A pre-read is also used to infer whether an upsert created or updated the
row. Without a pre-read, an upsert uses the `updated` verb and
`metadata.upsertBranch: 'unknown'`. Concurrent writers can change the inferred
branch between the read and write.

If a before read fails inside a supported interactive transaction,
`readBefore: true` fails that write. `readBefore: 'best-effort'` reports the
error and attempts the write. A database error may already have aborted the
transaction. A failed before read outside a transaction is always best effort.
Install Logbird after query extensions that rewrite or authorize write selectors,
so it sees their effective arguments. Prefer field allowlists independently of
Prisma result-extension transformations.

### Transactions and delivery

Call `db.$transaction(async (tx) => …)` or `db.$transaction([...])` on the extended
client. The integration buffers successful observed writes and emits them once
Prisma reports that the transaction committed. It discards the buffer on
transaction failure, including commit failure. Use `tx` for all writes that must
commit together. A separate write on the root client still commits independently.
Additional query extensions on a derived client retain the capture hook.
On Prisma versions with nested transactions, releasing a savepoint keeps the
events buffered until the outer transaction commits.

Prisma 6 and 7 do not expose transaction identity or a post-commit callback in
query hooks. The adapter wraps the public transaction method and uses
feature-detected Prisma runtime metadata to associate writes with its buffer.
If that association is unavailable, for example when batch promises are passed
to an unextended client's transaction, it emits a successful statement
immediately with `metadata.transaction: 'uncommitted-unknown'`. Such an event
can describe a write that later rolls back. Detection is isolated so changes to
Prisma's runtime metadata cannot make before reads use an unrelated connection.

Delivery is in-memory and fail-open. Capture errors go to `onError`. Configure
the SDK's delivery callbacks for ingest failures and call `client.shutdown()` on
graceful shutdown. A process crash between commit and delivery can lose an event.
For guarantees across crashes, use a durable application outbox written in the
same database transaction.

### Request scope

Use the request audit function provided by your integration. For example, in a
Hono handler with Logbird middleware:

```ts
const booking = await withPrismaAudit(c.var.audit, () =>
  db.booking.update({ where: { id }, data: { status: 'confirmed' } }),
);
```

Import `withPrismaAudit` from `@logbird/prisma`. The callback's writes inherit the
audit function's actor, tenant and correlation. Pass `{ parentEventId }` as the
third argument to link the writes to a parent action. For an array transaction,
wrap the whole `$transaction` call so its Prisma promises stay lazy. A request-scoped
client can construct the extension with `audit` instead of `client`. The scoped
audit always takes precedence. Without an audit function, events go to the SDK
client with the configured system actor. An optional `tenant(model, row)` resolver
can supply a target tenant, overriding the audit function's tenant only when it
returns one. Its row is undefined for bulk writes.
