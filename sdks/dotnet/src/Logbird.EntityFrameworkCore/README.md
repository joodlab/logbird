# Logbird transactional outbox for EF Core

Store an audit event in the same PostgreSQL transaction as the change it describes, then deliver it to Logbird from a
worker. If the transaction commits, the event exists and is retried until Logbird answers for it. If it rolls back,
there is no event.

Use it when losing an event in a crash is not acceptable. Otherwise [`LogbirdClient.Track`](../../README.md) alone is
simpler: it keeps events in memory until they are sent.

Needs .NET 8 or later, EF Core 8 or later and `Npgsql.EntityFrameworkCore.PostgreSQL`. The base `Logbird` package does not
depend on EF Core.

> Used from this repository. There is no NuGet package.

```sh
dotnet add reference ../logbird/sdks/dotnet/src/Logbird.EntityFrameworkCore/Logbird.EntityFrameworkCore.csproj
```

## Set up the table

```csharp
protected override void OnModelCreating(ModelBuilder modelBuilder)
{
    // … your entities
    modelBuilder.AddLogbirdOutbox();   // or AddLogbirdOutbox("audit_outbox", schema: "audit")
}
```

```sh
dotnet ef migrations add AddLogbirdOutbox
```

The migration only creates one table and its indexes. Your existing tables do not change.

- **Order.** Apply the migration before you deploy code that stores events. Without the table, saving a change that has an
  event fails, and the change with it.
- **Rollback.** The older version of your application ignores the table, so leave it in place. `Down` drops it, together
  with every event Logbird has not confirmed. Before you run it, wait until `GetHealthAsync` reports no pending and no
  rejected event.
- **Without EF Core migrations.** `dotnet ef dbcontext script` prints the SQL.
- **With the TypeScript outbox.** The table has the same columns, indexes and constraints as that of `@logbird/outbox`. If
  a TypeScript service already created it, call `modelBuilder.Entity<OutboxEntry>().ToTable(t => t.ExcludeFromMigrations())`
  after `AddLogbirdOutbox`.
- **Permissions.** The process that stores events needs `INSERT` and `SELECT` on the table. The worker also needs `UPDATE`,
  and `DELETE` to prune.

## Store events

```csharp
builder.Services.AddDbContext<ShopContext>(options => options.UseNpgsql(connectionString));
builder.Services.AddLogbirdOutbox<ShopContext>(options =>
{
    options.Endpoint = new Uri("https://audit.example.com");
    options.IngestKey = builder.Configuration["Logbird:IngestKey"];
    options.Name = "shop";
});
```

`Add` puts the event in the context, so `SaveChanges` stores it in the same transaction as your changes:

```csharp
public sealed class Invoices(ShopContext db, AuditOutbox<ShopContext> outbox)
{
    public async Task PayAsync(Invoice invoice, string userId)
    {
        invoice.Status = "paid";
        outbox.Add(db, new AuditEvent("invoice.paid")
        {
            Actor = AuditActor.User(userId),
            Targets = { new AuditTarget("invoice", invoice.Id) },
        });
        await db.SaveChangesAsync();
    }
}
```

| Your write | Use |
| --- | --- |
| `SaveChanges`, with or without a transaction of your own | `Add` |
| `ExecuteUpdate`, `ExecuteDelete` or raw SQL in an open transaction | `EnqueueAsync`, which throws without one |
| Nothing, such as a denied request | `EnqueueStandaloneAsync` |

All three fix the id, time and redacted JSON of the event. Those bytes are what every attempt sends. They throw, and so
fail your transaction, for an event without an action, over 256 KB, or with an id Logbird refuses.

**Repeated operations.** `EnqueueAsync` stores the same id with the same content once, and throws `IdConflict` for other
content. If a request can be repeated, set both `Id` and `OccurredAt` on the event from the request, or the second one
differs by its time. With `Add`, a used id makes `SaveChanges` fail.

**Retrying execution strategies** (`EnableRetryOnFailure`). Create the event outside the delegate and set its `Id` and
`OccurredAt`, and use a new context for each attempt. A repeated attempt then cannot store a second event.

**Request context.** `BeforeSend` and the request context of `Logbird.AspNetCore` do not apply here. Take them from
`IAuditLog`:

```csharp
var request = audit.Carrier();
outbox.Add(db, new AuditEvent("invoice.paid")
{
    Actor = request.Actor,
    Tenant = request.Tenant,
    Context = { OperationId = request.OperationId, RequestId = request.RequestId, TraceId = request.TraceId },
});
```

Do not also `Record` or `Track` the same action, or it is stored twice.

### Changes to several records

Say on each change which record it belongs to. Logbird does not guess it from the targets.

```csharp
foreach (var item in new[] { from, to })
{
    var entry = db.Entry(item);
    var record = new ChangeRecord("stock_item", item.Id) { Version = item.Version.ToString(CultureInfo.InvariantCulture) };
    foreach (var change in AuditChanges.Between(entry.OriginalValues, entry.CurrentValues, new ChangesOptions { Record = record }))
    {
        moved.Changes.Add(change);
    }
}
```

`Between` compares every mapped property, the version too. Choose with `Only` or `Ignore`. A database-generated version such
as `xmin` has no new value before `SaveChanges`, so leave `Version` out for those.

Leave `ChangesOptions.Commit` unset. This code runs before the commit, so it cannot confirm one, and neither the outbox nor
Logbird fills it in.

## Deliver them

```csharp
builder.Services.AddLogbirdOutboxWorker<ShopContext>();
```

The hosted worker looks for events every 5 seconds (`PollInterval`). Call `outbox.Wake()` after a commit to deliver
sooner. It can run in every instance, or only in a separate process: concurrent workers do not send the same event. A
process that only stores events can leave `Endpoint` and `IngestKey` out. Without a host, call `DrainAsync` from any
scheduler.

What happens to an event depends only on what Logbird said about it:

| Answer | Event |
| --- | --- |
| Named in `ids` | `Delivered` |
| Named in `rejected` | `Rejected`, with the code. Never retried on its own. |
| Pending in a `503`, or not checked by the server | Stays `Pending`, retried after `Retry-After` |
| Timeout, lost connection, `429`, `5xx` | Stays `Pending`, retried with backoff up to about five minutes |
| `401`, `403`, `404`, a redirect | Stays `Pending` and is retried the same way. Health turns critical. |
| `413` for several events | Sent again in smaller requests |

An event whose requests keep failing with `400`, `403`, `422` or `500` is sent alone from the fourth attempt, so it cannot
hold back the others.

A pending event that was sent before may already be stored. Sending the same id and bytes again does not duplicate it while
Logbird still holds the first copy. If a process dies while sending, its events are free again after the lease (60 seconds
by default) and are sent unchanged. On shutdown the worker finishes the request in progress, so keep the host's
`ShutdownTimeout` above `RequestTimeout` (both default to 30 seconds).

Delivery order is not guaranteed. Logbird orders history by `OccurredAt`.

## Watch it

`GetHealthAsync` returns the `logbird.capture-health.v1` report. `JsonSerializer.Serialize(health)` writes the same document
as the TypeScript outbox.

| Status | Reasons |
| --- | --- |
| `Ok` | No known problem. A backlog younger than `WarnAfter` is ok. |
| `Warning` | `BacklogDelayed`: the oldest event waited 5 minutes |
| `Critical` | `BacklogDelayed` for 30 minutes, `DrainStalled` (events are due and nothing tried to send any for 5 minutes), `DeliveryRefused` (a bad key, endpoint or proxy limit), `EventsRejected` |
| `NoData` | The table is empty, which looks the same as capture that never ran |

As an ASP.NET Core health check:

```csharp
builder.Services.AddHealthChecks().AddAsyncCheck("audit-outbox", async () =>
{
    // An exception here means unknown. The health check service reports it as unhealthy.
    var health = await outbox.GetHealthAsync();
    return health.Status switch
    {
        CaptureHealthStatus.Critical => HealthCheckResult.Unhealthy(),
        CaptureHealthStatus.Ok => HealthCheckResult.Healthy(),
        _ => HealthCheckResult.Degraded(),
    };
});
```

Use it for alerts, not for readiness: a backlog is no reason to take the application out of service.

What the report cannot tell you:

- Whether your code stores an event everywhere it should.
- Whether delivered events are still in Logbird. `ReconcileAsync` checks that.
- Anything while the database is down. `GetHealthAsync` then throws. Treat an error or an old report as unknown.

## Find and repair problems

The table is an entity, so query it: `db.Set<OutboxEntry>().Where(e => e.State == OutboxState.Rejected)`. `Body` holds the
redacted event, which can be personal data.

- `CorrectAsync(id, event)` replaces a rejected event with a new one, linked through `Context.ParentEventId`. The original
  row stays as it was, marked with the new id.
- `RequeueAsync(ids)` sends settled events again with their original id and bytes, after the cause was fixed on the server.
- `DismissAsync(ids, reason)` records that rejected events will not reach Logbird, and stops the alarm.
- `ReconcileAsync(reader)` reads delivered events back and compares their content. It makes one read request per event and
  changes nothing. `Missing` events can be requeued. `Expired` ones are older than the project's retention period, so leave
  those. `Different` means Logbird holds other content under that id.

## Storage

Delivered rows stay until you delete them, and only those can be reconciled:

```csharp
await outbox.PruneAsync(DateTimeOffset.UtcNow.AddDays(-30));
```

It deletes at most 10,000 rows a call, and never a pending or rejected one.

## Example and tests

[`examples/efcore-outbox`](../../../../examples/efcore-outbox/README.md) runs the whole path. The tests skip without a
database. To run them, set `LOGBIRD_IT_POSTGRES` to an Npgsql connection string of a disposable database. They create a
schema of their own and drop it.
