# Logbird for Go

> Source only. This module has no released version: use it from a checkout of this repository, as shown below.

Needs Go 1.26 or later. The module has no dependencies outside the standard library.

| Package | Use it for |
| --- | --- |
| `github.com/joodlab/logbird/sdks/go` (package `logbird`) | Events, redaction, sending with a receipt per event, one record's history |
| [`.../outbox`](outbox) | Storing an event in the PostgreSQL transaction of its change, and delivering it afterwards |
| [`.../httpaudit`](httpaudit) | Giving every event of a request its verified actor, tenant and operation (`net/http`) |

[`examples/go-booking`](../../examples/go-booking) is a running application that uses all three.

## Install from a checkout

```sh
go mod edit -require github.com/joodlab/logbird/sdks/go@v0.0.0
go mod edit -replace github.com/joodlab/logbird/sdks/go=../logbird/sdks/go
```

## Record a change

Create the table once, in your own migrations, with the statements that `outbox.SchemaSQL("")` returns. Then:

```go
client, err := logbird.NewClient(logbird.Config{Endpoint: os.Getenv("LOGBIRD_ENDPOINT"), IngestKey: os.Getenv("LOGBIRD_INGEST_KEY")})
events, err := outbox.New(db, outbox.Config{Client: client, Source: "hotel"}) // db is a *sql.DB with any PostgreSQL driver

tx, err := db.BeginTx(ctx, nil)
if err != nil {
	return err
}
defer tx.Rollback()
// ... write the booking with tx ...
_, err = events.Enqueue(ctx, tx, logbird.Event{
	Action:  "booking.confirmed",
	Targets: []logbird.Target{{Type: "booking", ID: "bkg_101"}},
	Changes: []logbird.Change{{Field: "status", Before: "held", After: "confirmed", Record: &logbird.Record{Type: "booking", ID: "bkg_101"}}},
})
if err != nil {
	return err // Rolls back: the change is not committed without its event.
}
return tx.Commit()
```

Call `events.Drain(ctx)` every second or so in a long-lived process. Any number of processes can do it at once.

- **Commit.** `Enqueue` states `committed` and the transaction's id on each change that states no `Commit`. That is evidence
  because the event is a row of the same transaction. Pass only changes that this transaction made.
- **Refusals.** `EnqueueStandalone` stores an event that belongs to no change, such as a denied request.
- **Retries.** An event keeps its id and its exact bytes. Only events that Logbird did not confirm are sent again, after 1
  second, doubling to 5 minutes, or after the time Logbird asks for.
- **Monitoring.** Alert on the age and on the rejected count that `Stats` returns. Treat an error from it as unknown.
- **Repair.** Reconciling, correcting and dismissing events and deleting old receipts exist only in the TypeScript package
  [`@logbird/outbox`](../../packages/integrations/outbox). It uses the same table, and a test keeps both schemas equal.

## Identify the request

```go
audit := httpaudit.Middleware(httpaudit.Options{Identify: func(r *http.Request) logbird.Scope {
	session := sessionFrom(r.Context()) // Set by your own authentication middleware.
	return logbird.Scope{Actor: &logbird.Actor{Type: "user", ID: session.UserID}, Tenant: &logbird.Tenant{ID: session.TenantID}}
}})
handler := authenticate(audit(mux)) // Authentication runs first.
```

`Enqueue` and `EnqueueStandalone` read the scope from the context. The operation and request ids are new for each request; set
`TrustIDs` only behind a proxy that controls those headers. The client's address is recorded only with `ClientIP`. `Record`
also stores one event per writing request, with its path but not its query string.

For a background job, store `logbird.FromContext(ctx)` as JSON with the job. The worker restores it for each attempt:

```go
ctx = logbird.NewContext(ctx, scope.Job(logbird.Executor{Type: "worker", ID: "mailer", JobID: job.ID, Attempt: job.Attempt}, eventID))
```

## Send without an outbox

`client.Send(ctx, events...)` waits for the receipts. It has no queue in memory: when the process stops, what was not sent is
gone. Use it for a script, or where you handle the error.

| `errors.Is(err, ...)` | Meaning |
| --- | --- |
| `err == nil` | Logbird confirmed every event |
| `logbird.ErrRejected` | At least one event was refused for good. `Result.RejectCode` says why |
| `logbird.ErrUnsettled` | At least one event has no answer. It may be stored. Send its `Result.Prepared` again with `SendPrepared` |

Both can be true at once. `results` says which event is which. `Send` tries five times and stops when `ctx` ends, so give it a
context with a deadline. A wrong key and a redirect are not retried, and a redirect is never followed.

## Read one record's history

```go
reader, err := logbird.NewReader(logbird.ReaderConfig{Endpoint: endpoint, ReadKey: readKey})
page, err := reader.Record(ctx, logbird.RecordQuery{TenantID: session.TenantID, Type: "booking", ID: id, From: time.Now().AddDate(0, 0, -30)})
```

The read key can read every tenant, so call this on your server and take `TenantID` from the session. A query without a tenant,
a type, an id or a start is refused, and so is an answer that holds an event of another tenant. For the next page, pass
`page.NextCursor` as `Cursor` and `page.Range` as `From` and `To`. An error is not an empty history: tell the user that it is
unavailable.

## Redaction

It runs before an event is stored or sent. By default it replaces values under keys such as `password`, `token` or `apiKey` at any
depth, `Before` and `After` of a change to such a field, and credentials and card numbers inside other text. A shared fixture
checks these rules against the TypeScript and .NET SDKs.

```go
redaction := &logbird.Redaction{
	AddKeys:   []string{"email", "phone", "name"},
	KeepPaths: []string{"actor.name", "tenant.name"},
	Paths:     []string{"metadata.guest.contact"},
	Enable:    logbird.DetectEmail | logbird.DetectPhone,
}
```

Set it on `outbox.Config` or `logbird.Config`. The constructor returns an error for a path or pattern that it cannot use, and so does
`Prepare`: no event is stored without your rules.

- **Paths** start at the event and use its JSON names. `*` stands for one key or one index, as in `targets.*.name`. Write `\.`,
  `\*` or `\\` for that character inside a name.
- **`Paths`** always redacts the place it names. **`KeepPaths`** exempts a place from its own key and from the detectors, and
  what is below it is still checked. A path in both is redacted. A rule that matches a whole `actor`, `tenant`, target or
  `context` also wins over a path that keeps something inside it.
- **Detectors** look inside text. `SecretDetectors` run by default. `PersonalDetectors` run only when you enable them: they
  shorten an email address to `a***@***.com`, a phone number with a country code to `+****0958`, an IBAN to `****5432` and an
  IPv4 address to `***.***.***.9`. `Disable` wins over `Enable`. Enabled detectors also change ids and version numbers in
  `Metadata` that look like a phone number or an address, so keep those places with `KeepPaths`.
- **`Patterns`** add your own expressions. `Replacement` changes `[redacted]`, for example to nothing with `new("")`.

Identifiers are never redacted, also not by a path, so do not use personal data as an id. The [TypeScript
reference](../../packages/sdk/README.md#scan-values) lists what each detector recognizes. Two things differ here: text of any
length is scanned, and a rule that names an identifier is ignored without a warning.

## In production

- Use an `https` endpoint. Keep both keys in your secret store, and give the ingest key to the process that drains and the read
  key to the process that serves history. They are different keys.
- Allow the database user to select, insert and update on the outbox table. Nothing here needs to delete or to change the schema.
- Give the process at least the client's `Timeout` (30 seconds by default) to stop. `Drain` finishes the request in progress and
  stores its receipts after `ctx` ends. A process that is killed sends its events again when their lease ends, `Timeout` plus 30 seconds.
- Receipts stay in the table until you delete them, for example with `prune` of `@logbird/outbox`.
- Behind a proxy that asks for a client certificate or its own CA, pass an `HTTPClient`.

## Version

The module is used from a checkout, so its version is the commit you check out. Pin that commit: until there is a release, an
update can change this API. `logbird.Version` is only what the SDK reports to Logbird. It repeats the version of the
repository, and `TestVersion` fails when they differ. Whoever changes the version in the root `package.json` changes
`Version` in [`client.go`](client.go) too.

## Test

```sh
go vet ./... && go test ./...
cd outbox/integration && LOGBIRD_TEST_DATABASE_URL="postgres://...@127.0.0.1:5432/dev?sslmode=disable" go test ./...
```

The second line needs a local PostgreSQL. It creates a schema per test, with the drivers `lib/pq` and `pgx`, and drops it again.
Without the variable those tests are skipped. [CI](../../.github/workflows/go.yml) runs them, the example and the race detector
with Go 1.26 and the current release.
