# Go booking service

> Runs from this repository only: the [Go SDK](../../sdks/go) has no released version.

A fictional hotel with two tenants, with `net/http`, `database/sql` and PostgreSQL. A guest's booking is confirmed, a mail is sent
by a retried job, and staff read the booking's history.

| File | Shows |
| --- | --- |
| [`session.go`](session.go) | Actor and tenant from the verified session |
| [`hotel.go`](hotel.go) | `confirm`: the change, its event and its job in one transaction. `bookingChanges`: the one list of fields a history may show |
| [`jobs.go`](jobs.go) | Attempts linked to the request, retries, and the loop that delivers the outbox |
| [`http.go`](http.go) | The order of the middleware, and history that the server reads for its own tenant |
| [`main.go`](main.go) | Configuration and an orderly stop |

## Run it

You need Go 1.26 or later, a development PostgreSQL 13 or later, and a Logbird with a disposable project and its two keys.

```sh
cd examples/go-booking
export DATABASE_URL="postgres://user:password@127.0.0.1:5432/dev?sslmode=disable"
export LOGBIRD_ENDPOINT="http://127.0.0.1:4601" LOGBIRD_INGEST_KEY="..." LOGBIRD_READ_KEY="..."
go run .
```

In another shell:

```sh
curl -X POST -H "Authorization: Bearer demo-lina" -d '{"guestNote":"Quiet room"}' http://127.0.0.1:8080/bookings/bkg_101/confirm
curl -H "Authorization: Bearer demo-lina" http://127.0.0.1:8080/bookings/bkg_101/history
curl -X POST -H "Authorization: Bearer demo-omar" http://127.0.0.1:8080/bookings/bkg_101/confirm
curl -H "Authorization: Bearer demo-omar" http://127.0.0.1:8080/bookings/bkg_101/history
```

Lina works for Azure Hotels, which has `bkg_101` and `bkg_102`. Omar works for Cedar Inn, which has `bkg_201` and `bkg_202`. Omar's
request is refused, and the last history shows only that refusal. The fictional mail provider never answers the first attempt.

`ADDR` changes the address and `DATABASE_SCHEMA` the PostgreSQL schema. `DROP SCHEMA logbird_go_demo CASCADE` removes the stored data and starts the demo over.

## What is recorded, and when

| What happened | Event | Stored |
| --- | --- | --- |
| A booking was confirmed | `booking.confirmed` | In the transaction of the change |
| The same request arrived again | None: nothing changed | |
| The booking is not this tenant's | `booking.confirm_refused`, `denied` | On its own, before the answer |
| Sending the mail failed | `booking.confirmation_failed`, once per attempt | With the job's next attempt |
| The mail was sent | `booking.confirmation_sent` | In the transaction that notes it |

- If the event or the job cannot be stored, or the caller leaves first, the booking stays held.
- When Logbird is down, bookings go on. The events wait in `logbird_outbox`, and the log shows how many and for how long.
- A worker that stops between sending a mail and noting it sends the mail again, with the same key for the provider. After five
  attempts the job stays in `mail_job` for someone to look at.
- The guest's address and note never reach the outbox or Logbird. The history says that the note changed.

## Before you use this in production

Read [In production](../../sdks/go/README.md#in-production). Also replace the sign-in and the mail provider, create the tables in your
own migrations, and use a database user that cannot create schemas. Run the workers in a process of their own if your API
stops often, and alert on `Stats`.

## Test

```sh
LOGBIRD_TEST_DATABASE_URL="postgres://...@127.0.0.1:5432/dev?sslmode=disable" go test .
```

Each test has a schema of its own and drops it. Set `LOGBIRD_TEST_ENDPOINT`, `LOGBIRD_TEST_INGEST_KEY` and `LOGBIRD_TEST_READ_KEY`
as well to run the application against a disposable Logbird project.
