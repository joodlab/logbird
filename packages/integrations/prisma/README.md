# Logbird for Prisma

Capture top-level model writes from a generated Prisma 6 or 7 client in Node.js.
Install `@logbird/prisma` and `@logbird/sdk` at the same version. For 0.6.0, use the
[GitHub Release tarballs](https://github.com/joodlab/logbird/blob/master/docs/integrating-a-backend.md#install-from-tarballs)
for both packages. The Prisma adapter is unavailable on npm at that version.
Use a Node version supported by your Prisma client.

Choose the setup for your Prisma version. For Prisma 7 with PostgreSQL,
install `@prisma/adapter-pg` and use the client path from your generator's
`output` setting.

```ts
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';

const base = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }),
});
```

For Prisma 6 with the default `prisma-client-js` generator, use this instead.

```ts
import { PrismaClient } from '@prisma/client';

const base = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL! });
```

Then extend `base`. Replace the example model and scalar field names with their
exact names in `schema.prisma`, including capitalization. Use the Prisma names
even when `@map` or `@@map` changes the database names. Installation checks
explicitly configured models and the primary keys, included fields and excluded
fields of captured models. A misspelling throws before the first write.

```ts
import { logbirdPrisma } from '@logbird/prisma';
import { Logbird } from '@logbird/sdk';

const client = new Logbird({
  endpoint: process.env.LOGBIRD_ENDPOINT!,
  apiKey: process.env.LOGBIRD_INGEST_KEY!,
});

const db = base.$extends(
  logbirdPrisma({
    client,
    systemActor: { type: 'system', id: 'booking-service' },
    defaultCapture: { capture: 'skip' },
    models: {
      Booking: { capture: 'full', fields: { include: ['status', 'roomId'] } },
      Guest: { capture: 'full', fields: { include: ['note'], values: 'names-only' } },
      Room: { capture: 'summary' },
      Session: { capture: 'skip' },
    },
    onError: (error) => console.error('Prisma audit capture failed', error.name),
  }),
);
```

Classify each model explicitly. Unclassified models warn once and use
`defaultCapture`, which defaults to `{ capture: 'skip' }`.
**Only opt into `defaultCapture: { capture: 'full' }` if every unclassified
model may expose its scalar values, including models added later.** Use an allowlist of scalar
fields for `full`. `exclude` removes fields from changes, and
`values: 'names-only'` records just the names of the selected fields.
`summary` records the action and available row identity.
Shared include and exclude lists apply to the scalar fields present on each unclassified model.
If the default primary key is missing, the extension calls `onError`, skips the before-read
and records the write with an unknown target when the key cannot be resolved.

The target contains the primary key, including every component of a compound
key. The default key is `id`. Set `primaryKey` to a single field name or an
ordered array of field names. Compound IDs are JSON arrays in that order.
For example, search for the compound ID `[1,"2026-12-01"]` in Explorer with
`target:"[1,\"2026-12-01\"]"`.
BigInt IDs are decimal strings. Construction rejects an `exclude` entry for a
key or a `names-only` policy that selects a key. You can omit a key from a
changes allowlist while still recording it in the target. Use `skip` for models
whose row identities must stay out of the audit stream.

Default actions use the model name in lowercase snake_case followed by the verb.
Creating a `Booking` emits `booking.created` and creating a `RoomNight` emits
`room_night.created`. A target keeps the original model name, for example
`{ type: 'Booking', id: 'b1' }`. Override the default with the
`action(model, verb, operation)` option. It receives the original model name,
the event verb and the Prisma operation. If `select` or `omit` hides the key,
the extension uses an unambiguous key from `where` or `data` when available.
Otherwise it emits an untargeted event with `metadata.target: 'unknown'`.
The caller's selection and result are preserved.

`createMany`, `updateMany`, `deleteMany`, `createManyAndReturn` and
`updateManyAndReturn` produce one summary with `metadata.count` for a nonzero
count. Returning operations use the returned row count. Bulk summaries omit
row targets and values. Nested writes, cascades and raw SQL writes such as
`$executeRaw` require explicit audit events.

### What each change states

> Not in 0.6.0. Until a release carries it,
> [build the tarballs from a checkout](https://github.com/joodlab/logbird/blob/master/docs/integrating-a-backend.md#install-from-tarballs).
> The server needs ClickHouse migration `014_change_attribution.sql`; an older one keeps these fields in the original payload
> only.

With `capture: 'full'`, every entry of `changes` says which record it belongs to and what is known of the commit:

```jsonc
{
  "field": "status", "before": "HELD", "after": "CONFIRMED",
  "record": { "type": "Booking", "id": "bkg_501", "version": 4 },
  "commit": { "state": "committed" }
}
```

| Stated | When | Otherwise |
| --- | --- | --- |
| `record` | The write concerns one row and its primary key is known. It equals the event's target. | Left out |
| `record.version` | You set `version` to the model's version column and the write returned it as text or a whole number. | Left out |
| `commit.state: 'committed'` | The write ran outside a transaction and succeeded, or its outermost `$transaction` resolved with nothing in it that puts the commit in doubt. | `'unknown'`, with the uncertainty marker described [below](#transactions-and-delivery) |

```ts
Booking: { capture: 'full', version: 'revision', fields: { include: ['status', 'roomId'] } },
```

- The adapter only reads the version column. Your application increments it. A deletion states no version, because no
  version follows it. A date such as `updatedAt` is not used as a version.
- `rolled_back` never appears: the events of a rolled-back transaction are discarded.
- There is no `commit.id`: Prisma's transaction ID cannot be looked up in the database.
- `names-only` changes state the record and the commit, still without values. Bulk and `summary` events have no
  `changes`, so they state neither.
- A transaction opened with raw SQL outside `$transaction` (`$executeRaw` with `BEGIN`) makes every later root write on
  that client `unknown`. A transaction opened on the driver itself, behind Prisma, cannot be seen: do not share such a
  connection with the captured client.

### Before values

By default, creates emit returned scalar values including nulls. Updates emit
returned values for scalar fields named in `data`, and deletes use the deleted
row as the before snapshot. `readBefore: true` adds one `findUnique` for full updates and for
both full and summary upserts where a same-client read is available. Each
lookup adds a database round trip and extends the time spent inside an
interactive transaction. Deletes and summary updates need no extra read.
Interactive transactions use their transaction client. Bulk writes and array
transactions have no before queries.
An update with a before snapshot emits the actual differences among the returned
fields. Snapshots can race with another writer at the database's default isolation
level. A pre-read is also used to infer whether an upsert created or updated the
row. Without a pre-read, an upsert keeps the `updated` verb for compatibility,
sets `metadata.upsertBranch: 'unknown'` and omits changes because either branch
could have run. Concurrent writers can change the inferred
branch between the read and write.

If a before read fails inside a supported interactive transaction,
`readBefore: true` fails that write. `readBefore: 'best-effort'` reports the
error and attempts the write. A database error may already have aborted the
transaction. A failed before read outside a transaction is always best effort.
Install Logbird after query extensions that rewrite or authorize write selectors
to align the before-read with the effective selector. On the root client,
before-reads use the client supplied when Logbird was installed. Read policies
added to a derived client do not apply to that before-read. Capture records
stored scalar values under the field policy. Prisma computed fields and result
extensions do not mask those values, and dependencies fetched for a computed
projection can appear in the engine result. Apply your own audit field
allowlist or names-only policy to protect those fields.

### Transactions and delivery

Use the extended client's interactive or array `$transaction` to buffer
observed writes until the transaction settles. Ordinary commits deliver
buffered events, and a callback that rolls back discards them. A retrying
transaction extension gets a fresh buffer per callback invocation. Late
captures follow the settled outcome. With Prisma's native nested transaction
API, releasing a savepoint forwards its events to the outer transaction.
Additional query extensions on derived clients preserve capture. Install
Logbird once per client chain. A second installation throws a setup error.
Writes through an existing Node.js `AsyncResource` can still join an active
interactive transaction when its ID identifies one frame on that client.
Ambiguous IDs leave the outcome uncertain.

A caught statement error can abort PostgreSQL even when Prisma resolves the
outer promise. In that case, the extension emits the frame's observed writes
with `outcome: 'unknown'` and `metadata.transaction: 'uncommitted-unknown'`.
The marker is conservative. A caught Prisma `P2025` (record missing) can also
trigger it when PostgreSQL commits the other writes. Search Explorer with
`outcome:unknown metadata.transaction:uncommitted-unknown`. Outcome charts
group these events under **Other**.
Raw transaction control inside the frame, including manual savepoints,
rollback and commit, is unsupported and marks affected events uncertain.
Detection is conservative and may flag raw SQL text that resembles a
transaction command. Raw statements themselves do not produce audit events.

On compatible runtimes the extension observes the engine result before Prisma
runs the rest of the extension chain. If a post-query hook rejects a write
whose execution was observed, the extension preserves it with the uncertainty
marker, including when an array transaction rejects after execution. A batch
rejection from the engine that establishes rollback discards its buffer. An
interactive callback that returned successfully followed by a rejected
transaction can also have an indeterminate commit result. The marker means
the event can describe either a committed or a rolled-back write.

The adapter uses guarded Prisma runtime transaction IDs and engine request
methods. Missing or unreadable transaction metadata disables the before-read
and emits observed writes as uncertain. This includes batch promises passed to
an unextended client. If the engine observer is unavailable, capture skips
the before-read and emits uncertain events for resolved query results,
including results from a batch that subsequently rejects.
It cannot distinguish a post-query hook rejection from a rejected database
request in that case. Hooks that defer or replace database execution and
forcibly disconnected clients can also prevent observation. Use a database
outbox when every committed change needs authoritative audit evidence.

Delivery is in-memory and fail-open. Capture errors go to `onError`. Configure
the SDK's delivery callbacks for ingest failures and call `client.shutdown()` on
graceful shutdown. A process crash between commit and delivery can lose an event.
For guarantees across crashes, store the event in the same database transaction
with [`@logbird/outbox`](../outbox/README.md).

Choose one of the two for each model, or its writes are recorded twice:

| | This adapter | `@logbird/outbox` |
| --- | --- | --- |
| Records | Every single-row write, automatically | What you pass to `enqueue` |
| Event leaves the process | After the commit, from memory | From a table row that committed with the write |
| A crash after the commit | Can lose the event | Cannot |
| Setting for the model | `full` or `summary` | `skip` |

`skip` applies to the whole model. Its writes outside your `enqueue` calls are then not recorded, so keep them behind one
function. [The transactional outbox example](../../../examples/transactional-outbox) uses both on one client.

### Request scope

Use the request audit function provided by your integration. For example, in a
Hono handler with Logbird middleware:

```ts
const booking = await withPrismaAudit(c.var.audit, () =>
  db.booking.update({ where: { id }, data: { status: 'confirmed' } }),
);
```

Import `withPrismaAudit` from `@logbird/prisma`. The callback's writes inherit the
audit function's actor, impersonator, tenant and correlation from the individual
write's async context, even when the transaction settles in another context.
Pass `{ parentEventId }` as the
third argument to link the writes to a parent action. For an array transaction,
wrap the whole `$transaction` call so its Prisma promises stay lazy. A request-scoped
client can construct the extension with `audit` instead of `client`. The scoped
audit always takes precedence. Without an audit function, events go to the SDK
client with the configured system actor. An optional `tenant(model, row)` resolver
can supply a target tenant, overriding the audit function's tenant only when it
returns one. Its row is undefined for bulk writes.
