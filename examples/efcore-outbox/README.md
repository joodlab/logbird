# EF Core outbox example

Two fictional bookshops move stock. The first move changes two records and stores one audit event in the same
transaction. The second asks for more copies than the shop has, so its changes and its event roll back together. A hosted
worker then delivers the event, and the example compares what it sent with what Logbird stored.

You need the .NET 8 SDK or newer, a PostgreSQL database and a running Logbird. Set these in your shell, never in a commit:

| Variable | Value |
| --- | --- |
| `ConnectionStrings__Shop` | An Npgsql connection string of a development database. The example creates its own schema, `logbird_efcore_example`. |
| `Logbird__Endpoint` | Defaults to `http://127.0.0.1:4601` |
| `Logbird__IngestKey` | An ingest key of a disposable project |
| `Logbird__ReadKey` | Optional. A read key of the same project, for the comparison |

From the repository root:

```sh
dotnet run --project examples/efcore-outbox
```

```text
Moved 3 copies: event 019b4b7e-…
Moving 50 copies rolled back: the shop does not have them
Before the worker starts: ok, 1 pending (1 never sent), 0 rejected
After the worker ran: ok, 0 pending (0 never sent), 0 rejected
Compared with Logbird: 1 checked, 1 matched, 0 missing, 0 different
```

Stop Logbird and run it again: the event stays pending, and the example prints the health report and exits with status 1.
Start Logbird and run it once more. Both events arrive.

- `StockTransfer.cs` names the record and its version on each change, and stores the event with the change.
- `Migrations` has the outbox as a migration of its own, added to a schema that already existed.

`DROP SCHEMA logbird_efcore_example CASCADE` removes what the example stored in PostgreSQL.
The [outbox guide](../../sdks/dotnet/src/Logbird.EntityFrameworkCore/README.md) explains delivery, health and repair.
