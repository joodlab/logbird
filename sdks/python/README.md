# Logbird for Python

Record who did what to which record from a Python backend, and read that history back.

- Core client with no dependencies, for Python 3.11 and newer
- [Django](#django), [FastAPI](#fastapi) and [SQLAlchemy](#sqlalchemy) integrations
- An outbox for PostgreSQL that stores the event in the same transaction as the change

New to Logbird? Follow the [guide](../../docs/sdk-python.md). To see what differs from the TypeScript and .NET SDKs, read
the [SDK comparison](../../docs/sdk-compatibility.md).

## Install

The package is not published. There is no `logbird` on PyPI, and if one appears there, do not install it unless this
page says that it is ours. Install from a checkout of this repository, with the extras you need:

```sh
pip install "./logbird/sdks/python[django]"
pip install "./logbird/sdks/python[fastapi,sqlalchemy]"
```

The `sqlalchemy` extra installs psycopg 3 without its C library. Add `psycopg[binary]` if your system has no `libpq`.

## Record events

```python
import os

from logbird import Logbird

client = Logbird("https://audit.example.com", os.environ["LOGBIRD_INGEST_KEY"])

client.track(
    {
        "action": "invoice.sent",
        "actor": {"type": "user", "id": "42"},
        "tenant": {"id": "acme"},
        "targets": [{"type": "invoice", "id": "inv_1001"}],
        "changes": [{"field": "status", "before": "draft", "after": "sent"}],
    }
)
```

Create one client per process. Field names are the ones Logbird uses on the wire, so `occurredAt` and not `occurred_at`.
Only `action` is required. Type checkers know the fields through `logbird.Event`. The [event
reference](../../docs/concepts.md) explains them.

`track` returns the event's id. It never raises and never waits for the network.

The endpoint must use `https`, except on this machine. Pass `allow_insecure_http=True` only for a network you trust.
Proxy environment variables are not used.

### Values

An event is copied and turned into JSON when you record it, so later changes to your objects do not matter.

| Python | Sent as |
| --- | --- |
| `Decimal`, `UUID` | Text, with every digit kept |
| `date`, `time`, `datetime` | ISO 8601 text |
| `Enum` | Its value |
| `NaN` and infinities | `null` |
| `None` in a top-level field | The field is left out, even when `defaults` sets it |
| A set, bytes or your own class | Refused, because its JSON form would be a guess |

`occurredAt` must have a time zone. Use `datetime.now(UTC)`.

## What happens to an event

| Situation | In-memory client (`track`, `audit.record`) | Outbox (`enqueue`) |
| --- | --- | --- |
| Your transaction rolls back | The event is still sent | The event is gone too |
| The process is killed | Events not sent yet are lost, and nothing can report them | Sent later |
| Logbird cannot be reached | Kept in memory and retried, up to `max_queue_size` events | Kept in the table and retried until it answers |
| The answer is lost | Sent again with the same id and content, so it is stored once | The same |
| Logbird refuses the event | Reported to `on_drop` | Kept in the table as `rejected` |
| The key is wrong | Dropped and reported to `on_drop` | Kept and retried |

In tests, pass `enabled=False` to either one. Nothing is then stored or sent, and no key is needed.

Use the outbox when a missing event is not acceptable. Use the client for the rest, and for events that have no
database write, such as a refused action.

Neither one makes a successful `flush` proof of storage: events that were given up count as settled too. Look at
`on_drop`, `client.dropped` or the outbox table.

### Retries

- The client sends up to `batch_size` events (100) every `flush_interval` seconds (1), from one background thread.
- Without an answer, and for HTTP 429 and 5xx, it tries `max_retries` (5) more times and waits longer each time. It
  honors `Retry-After` up to a minute.
- An answer can settle some events of a request and leave others open. Only the open ones are sent again.
- An event counts as stored only when the answer names it and the answer adds up. Anything else is retried.
- After the last retry the events go back to the queue for the next attempt.
- Other 4xx answers and redirects drop the batch. A redirect is never followed, because the key would go with it.

### Drops and errors

```python
def on_drop(drop: Drop) -> None:
    metrics.increment("audit.dropped", reason=drop.reason)


client = Logbird(endpoint, key, on_drop=on_drop, on_error=report, on_warning=print)
```

| `drop.reason` | Meaning |
| --- | --- |
| `rejected` | Logbird refused the event. `drop.code` says why |
| `http_error` | Logbird refused the request. `drop.status` has the HTTP status |
| `queue_full` | More than `max_queue_size` (10,000) events were waiting. `drop_policy` chooses whether the oldest or the newest goes |
| `shutdown` | The client closed first |
| `invalid`, `too_large`, `too_deep` | The event has no valid form, exceeds 256 KiB, or is nested deeper than 100 levels |
| `filtered`, `before_send_failed`, `redaction_failed` | Your hook returned `None`, your hook failed, or redaction could not run |
| `callback_reentry` | A callback recorded an event. This only counts in `client.dropped` |

`drop.may_be_stored` is true when an earlier attempt may have stored the event after all. Resend `drop.body` only as it
is, with the same id. `drop.body` is redacted but still holds audit data, so keep it out of your logs.

Failures are also logged to the `logbird` logger, with a code and never with event content or keys. Callbacks run on the
background thread, or in the caller's thread for an event that `track` refused. Do not call `flush` or `close` in them.

`on_warning` receives events that were stored after Logbird adjusted something, such as a list that was too long.

### Shutdown

`client.close()` stops capture and sends what is queued, for at most `shutdown_timeout` seconds (10). It raises
`LogbirdError` when events were left. It also runs when the interpreter exits, but not when the process is killed or
ends through `os._exit`. Call `client.flush(timeout)` to wait without closing, for example at the end of a serverless
invocation.

After `fork`, the child starts with an empty queue and its own thread. The parent still sends its own events, so nothing
is sent twice. A server may therefore load your app before it forks its workers.

## Redaction

Secrets are removed before an event is queued, stored in an outbox or given to a callback. By default this covers:

- Keys that contain words such as `password`, `secret`, `token`, `api_key`, `authorization` or `cookie`, at any depth
- A change whose `field` has such a name
- Private keys, URL passwords, authorization headers, JWTs, known API key formats and payment card numbers inside text

Personal data stays unless you say otherwise:

```python
from logbird import Redaction, ValuePattern

redaction = Redaction(
    add_keys=["passport"],
    paths=["metadata.guest.contact", "targets.*.name"],
    keep_paths=["metadata.token_count"],
    detectors={"email": True, "phone": True, "iban": True, "ipv4": True},
    patterns=[ValuePattern(r"\bEMP-\d{6}\b")],
)
client = Logbird(endpoint, key, redaction=redaction)
```

Ids of actors, tenants, targets and operations are never redacted, because history could no longer be found by them. Do
not use a secret or an email address as an id. Text over 65,536 UTF-16 units is not scanned. A custom pattern runs on
every text, so keep it simple.

`before_send` can change or drop an event. It runs before redaction, so what it adds is redacted too.

## Actor, tenant and request

`Audit` adds the same fields to every event of a request or job:

```python
from logbird import Audit, request_context

audit = Audit(
    client,
    actor={"type": "user", "id": str(user.id)},
    tenant={"id": user.tenant_id},
    context=request_context(request.headers),
)
audit.record("invoice.sent", targets=[{"type": "invoice", "id": "inv_1001"}])
```

- `audit.record(...)` queues an event in memory and never raises.
- `audit.event(...)` returns the complete event for an outbox, and raises when the actor or tenant cannot be read.
- `actor`, `tenant`, `impersonator` and `executor` can be functions. They then run for each event. When one fails,
  `record` leaves the field out and reports `capture_failed`. It never falls back to the client's defaults.

Take the actor and tenant from what your server authenticated, never from the request body or a header.

`request_context` reads a valid `traceparent` and the user agent. It ignores `x-request-id` and `x-logbird-operation`
unless you turn them on, because any caller can send them. It never guesses the client address: pass `ip=` with the one
your proxy setup vouches for.

### Background jobs

```python
# In the request
queue.enqueue("send_invoice", invoice_id, audit.carrier())

# In the job
audit = Audit.from_carrier(client, carrier, executor={"type": "worker", "id": "mailer", "jobId": job.id})
audit.record("invoice.emailed", targets=[{"type": "invoice", "id": invoice_id}])
```

The job keeps the user who caused it as the actor, and names itself as the executor. Without a carrier the actor is
`system`. The carrier is plain JSON with the same names as in the TypeScript SDK. Whoever can write to your queue can
write a carrier, so accept them only from your own queue.

## Changes

```python
from logbird import changes_between

changes_between({"status": "draft", "vat": 15}, {"status": "sent", "vat": 15}, only=["status", "vat"])
# [{"field": "status", "before": "draft", "after": "sent"}]
```

Pass `None` for a record that was created or deleted. Objects are compared field by field to five levels, lists as one
value. Prefer `only` to `ignore`: a column you add later is then not recorded by accident.

When one event changes several records, state the record on each change with `record={"type": "invoice", "id": "7"}`.
`commit={"state": "committed", "id": "..."}` states what you checked about the write. Nothing is inferred when you leave
them out. `reader.get(id).payload` returns both. Search results return them only from a server that has
[migration 014](../../docs/sdk-compatibility.md#what-the-server-needs).

## Django

Install the `django` extra, and set:

```python
# settings.py
LOGBIRD = {
    "ENDPOINT": "https://audit.example.com",
    "INGEST_KEY": os.environ["LOGBIRD_INGEST_KEY"],
    "TENANT": "shop.audit.tenant",
}
```

`TENANT` is a function, or its dotted path, that takes the request and returns the tenant or `None`. `ACTOR` works the
same way and defaults to the id of `request.user`. The other settings are `IMPERSONATOR`, `IP`, `DEFAULTS`,
`REDACTION`, `ENABLED`, `ALLOW_INSECURE_HTTP`, `BEFORE_SEND`, `ON_ERROR`, `ON_DROP`, `ON_WARNING`,
`USE_OPERATION_HEADER` and `USE_REQUEST_ID_HEADER`. An unknown name is an error.

```python
from logbird.django import audit

audit(request).record("report.exported")
```

Every call for one request shares the same operation id. In an async view, use
`await sync_to_async(audit(request).record)("report.exported")`, because `request.user` reads the database.

### Outbox

Add `"logbird.django"` to `INSTALLED_APPS`, run `migrate`, and keep `python manage.py logbird_outbox` running.

```python
with transaction.atomic():
    invoice = Invoice.objects.select_for_update().get(pk=invoice_id, tenant_id=tenant_id)
    before = field_values(invoice, ["status", "total"])
    invoice.status = "sent"
    invoice.save()
    get_outbox().enqueue(
        audit(request).event(
            "invoice.sent",
            targets=[{"type": "invoice", "id": str(invoice.pk)}],
            changes=changes_between(before, field_values(invoice, ["status", "total"])),
        )
    )
```

Django does not tell anyone about `QuerySet.update()`, `bulk_create()` or raw SQL, so this package does not record model
changes by itself. Record them where you make them.

## FastAPI

```python
from logbird.fastapi import audit_dependency

RequestAudit = Annotated[
    Audit,
    Depends(
        audit_dependency(
            client,
            current_user,
            actor=lambda user: {"type": "user", "id": str(user.id)},
            tenant=lambda user: {"id": user.tenant_id},
        )
    ),
]


@app.post("/reports")
def export_report(audit: RequestAudit) -> None:
    audit.record("report.exported")
```

`current_user` is your own dependency that authenticates the request. FastAPI runs it once and shares the result. When it
refuses the request, the endpoint does not run and nothing is recorded.

`record` does not block, so it is safe in an `async def` endpoint. `Reader`, `flush`, `close` and `drain` do block: use
them in `def` endpoints or with `run_in_threadpool`. Close the client in your lifespan handler.

## SQLAlchemy

The outbox works with SQLAlchemy 2 and psycopg 3 on PostgreSQL.

```python
from logbird.sqlalchemy import SqlAlchemyOutbox, model_changes, outbox_table_sql

outbox = SqlAlchemyOutbox(engine, endpoint="https://audit.example.com", ingest_key=key)

with Session(engine) as session, session.begin():
    invoice = session.get_one(Invoice, invoice_id)
    invoice.status = "sent"
    changes = model_changes(invoice, only=["status", "total"])
    outbox.enqueue(session, audit.event("invoice.sent", changes=changes))
```

Create the table with the statements of `outbox_table_sql()` in your own migration, for example with `op.execute` in
Alembic.

`model_changes` reads what SQLAlchemy tracked, so call it before the flush. It raises when an old value was never loaded
instead of recording a wrong one. It cannot see `session.execute(update(...))`.

With an `AsyncSession`, call `await session.run_sync(lambda sync: outbox.enqueue(sync, event))`. Sending always uses a
normal `Engine`.

## The outbox

`enqueue` prepares and redacts the event, and inserts it with your transaction. It raises when Logbird would refuse the
event for its size or id, so your transaction fails instead of losing the event. Storing the same id with the same
content again does nothing. Other content under a used id raises `id_conflict`.

Send the events from a separate process or a thread:

```python
stop = threading.Event()
outbox.run(stop)  # until stop is set
outbox.drain()  # or once, for a scheduled job
```

- Any number of workers can share a table. Each event is leased to one of them for 90 seconds.
- A worker that crashes after sending causes a second delivery with the same id and content. Logbird stores it once.
- Failed events wait one second, then twice as long each time, up to about five minutes.
- An event that keeps failing with others is sent alone, so it does not hold them back.
- Events can arrive out of order. `occurredAt` keeps when they happened.

Watch `outbox.stats()`. Alert when `oldest_pending_at` gets old or `rejected` is above zero. A rejected event is never
sent again. Find it with `SELECT id, reject_code FROM logbird_outbox WHERE state = 'rejected'`, store a corrected event
under a new id if needed, then close it with `outbox.resolve(id, reason="...", corrected_by=new_id)`.

Delivered rows stay until you call `outbox.prune(delivered_before)`. The table holds audit data, so protect it like the
records it describes.

## Read history

```python
from datetime import UTC, datetime

from logbird import EVERYTHING, Reader, trail_query

reader = Reader("https://audit.example.com", os.environ["LOGBIRD_READ_KEY"])
start = datetime(2026, 1, 1, tzinfo=UTC)

page = reader.search(trail_query(target=("invoice", "inv_1001"), tenant="acme"), start=start)
for event in reader.iterate(trail_query(tenant="acme"), start=start, order="asc"):
    print(event["timestamp"], event["action"])
detail = reader.get("0193f2b6-6c00-7abc-8def-0123456789ab")
```

- `start` is required, because Logbird otherwise returns the last 24 hours and the result looks complete.
- `trail_query` raises for a selector without a value, such as `tenant=None`. It never widens the search.
- `iterate` fails when a page does not confirm the time range. It never ends early without an error.
- Every failure raises `LogbirdError`. Never show it as an empty history.
- Numbers in `detail.payload` with a decimal point become Python floats.

A read key can read the whole project. For a customer's history, let Logbird limit the reader:

```python
history = reader.scoped(user.tenant_id, target=("invoice", invoice.id), mask=["ip", "user_agent", "actor_email"])
page = history.search(EVERYTHING, start=invoice.created_at)
```

`scoped` creates a token for one minute. For the browser package
[`@logbird/embed`](../../packages/embed/README.md), return `reader.viewer_token(user.tenant_id).as_json()` from a route
that needs a signed-in user. A token also allows exports of its scope, so give it only to someone who may see all of it.

## Develop

```sh
cd sdks/python
python -m venv .venv
. .venv/bin/activate
pip install --upgrade pip  # --group needs pip 25.1
pip install -e ".[django,fastapi,sqlalchemy]" --group dev
ruff format --check . && ruff check . && mypy && pytest
```

Tests that need PostgreSQL are skipped without `LOGBIRD_TEST_DATABASE_URL`. They create and drop their own database.
`tests/test_live.py` runs against a real server when the `LOGBIRD_IT_*` variables are set.
`tests/test_typescript_outbox.py` needs Node and an installed `@logbird/outbox`. It looks in this checkout, or in the
folder of `LOGBIRD_TEST_TYPESCRIPT_OUTBOX`.
