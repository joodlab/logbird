# Logbird for Python

This guide takes a Python backend from nothing to its first stored event, then to a history page for your customers. It
covers Django, and FastAPI with SQLAlchemy. The [package README](../sdks/python/README.md) is the full reference, and
[the SDK comparison](sdk-compatibility.md) shows what the other SDKs do differently.

You need Python 3.11 or newer, PostgreSQL for the outbox, and a Logbird project with an **ingest key** and a **read
key**.

Both examples are complete apps that our tests run: [Django](../examples/django) and
[FastAPI with SQLAlchemy](../examples/fastapi).

## 1. Install

The package is not published. There is no `logbird` on PyPI, and if one appears there, do not install it unless the
[SDK comparison](sdk-compatibility.md#what-you-can-install) says that it is ours. Install from a checkout of this
repository:

```sh
git clone https://github.com/joodlab/logbird ../logbird
pip install "../logbird/sdks/python[django]"
# or
pip install "../logbird/sdks/python[fastapi,sqlalchemy]"
```

Keep both keys in environment variables on the server. Neither may reach a browser or your repository.

## 2. Say who is acting

Logbird stores the actor and tenant you send. Take them from the session your server already checked. If they come from
the request body, a customer can write history in someone else's name.

### Django

```python
# settings.py
INSTALLED_APPS = [..., "logbird.django"]
LOGBIRD = {
    "ENDPOINT": os.environ["LOGBIRD_ENDPOINT"],
    "INGEST_KEY": os.environ["LOGBIRD_INGEST_KEY"],
    "TENANT": "shop.audit.tenant",
}
```

```python
# shop/audit.py
def tenant(request):
    if not request.user.is_authenticated:
        return None
    membership = Membership.objects.filter(user=request.user).first()
    return {"id": membership.tenant_id} if membership else None
```

The actor is `request.user` unless you set `ACTOR`.

### FastAPI

```python
from logbird import Audit, Logbird
from logbird.fastapi import audit_dependency

client = Logbird(os.environ["LOGBIRD_ENDPOINT"], os.environ["LOGBIRD_INGEST_KEY"])

RequestAudit = Annotated[
    Audit,
    Depends(
        audit_dependency(
            client,
            current_user,  # your own dependency
            actor=lambda user: {"type": "user", "id": str(user.id)},
            tenant=lambda user: {"id": user.tenant_id},
        )
    ),
]
```

## 3. Record a first event

```python
# Django
from logbird.django import audit

audit(request).record("report.exported", targets=[{"type": "report", "id": "2026-01"}])
```

```python
# FastAPI
@app.post("/reports/{report_id}/export")
def export_report(report_id: str, audit: RequestAudit) -> None:
    audit.record("report.exported", targets=[{"type": "report", "id": report_id}])
```

Open the project in the console. The event shows the user, the tenant and the report.

`record` keeps the event in memory and sends it within about a second. It never slows down or breaks the request. If the
process is killed first, the event is lost. The next step is for events you cannot lose.

## 4. Store the event with the change

Without an outbox, the invoice and its event can disagree: the event is sent and the transaction rolls back, or the
invoice commits and the process dies. An outbox puts both in one transaction and sends the event afterwards.

### Django

Run `python manage.py migrate` once to create the table.

```python
with transaction.atomic():
    invoice = get_object_or_404(Invoice.objects.select_for_update(), pk=invoice_id, tenant_id=tenant_id)
    before = field_values(invoice, ["status", "total"])
    invoice.status = "sent"
    invoice.save(update_fields=["status"])
    get_outbox().enqueue(
        audit(request).event(
            "invoice.sent",
            targets=[{"type": "invoice", "id": str(invoice.pk)}],
            changes=changes_between(before, field_values(invoice, ["status", "total"])),
        )
    )
```

`changes_between` comes from `logbird`, the other helpers from `logbird.django`. Send the events with a process next to
your web server:

```sh
python manage.py logbird_outbox
```

### SQLAlchemy

Add the statements of `outbox_table_sql()` to a migration. In Alembic:

```python
from logbird.sqlalchemy import outbox_table_sql


def upgrade() -> None:
    for statement in outbox_table_sql():
        op.execute(statement)
```

```python
outbox = SqlAlchemyOutbox(engine, endpoint=os.environ["LOGBIRD_ENDPOINT"], ingest_key=os.environ["LOGBIRD_INGEST_KEY"])

invoice.status = "sent"
event = audit.event(
    "invoice.sent",
    targets=[{"type": "invoice", "id": str(invoice.id)}],
    changes=model_changes(invoice, only=["status", "total"]),
)
outbox.enqueue(session, event)
session.commit()
```

Send the events with `outbox.run(stop)` in a thread or a process of its own. The example starts a thread in the FastAPI
lifespan.

### What this guarantees

- The event exists if and only if the change committed.
- It is redacted before it reaches your table.
- It is sent at least once, always with the same id and content. Logbird stores one event.
- It is not sent if nothing runs the outbox. Alert on `outbox.stats().oldest_pending_at`.
- An event Logbird refuses stays in the table as `rejected` until you resolve it.

### Share the table with a TypeScript service

[`@logbird/outbox`](sdk-compatibility.md#one-table-for-typescript-and-python) uses the same table. Either SDK can send
what the other one stored, with the same id and text. Create the table once, and give every worker the same endpoint and
ingest key.

## 5. Continue in a background job

Pass `audit.carrier()` in the job's payload. In the job:

```python
audit = Audit.from_carrier(client, carrier, executor={"type": "worker", "id": "invoice-mailer"})
audit.record("invoice.emailed", targets=[{"type": "invoice", "id": invoice_id}])
```

The email then appears in the same operation as the request, with the user as the actor and the worker as the executor.

The client sends what is queued when the interpreter exits normally. A killed process does not get that far, and neither
does a child process of `multiprocessing`, which some worker pools use. There, call `client.flush()` at the end of the
job or use the outbox.

## 6. Show customers their history

Authorize the user first. Then let Logbird limit the read to their tenant, so that a mistake in your query cannot show
another customer's events.

```python
reader = Reader(os.environ["LOGBIRD_ENDPOINT"], os.environ["LOGBIRD_READ_KEY"])


def invoice_history(user, invoice):
    if invoice.tenant_id != user.tenant_id:
        raise NotFound
    scoped = reader.scoped(user.tenant_id, target=("invoice", invoice.id), mask=["ip", "user_agent", "actor_email"])
    return scoped.search(EVERYTHING, start=invoice.created_at)
```

When `LogbirdError` is raised, answer with an error. An empty list would tell the customer that nothing happened.

To show the history with the ready-made component [`@logbird/embed`](../packages/embed/README.md), give it a token route
instead:

```python
token = reader.viewer_token(user.tenant_id, mask=["ip", "user_agent", "actor_email"])
return token.as_json()  # with Cache-Control: no-store
```

Add your site's origin to the read key's embed origins in the console. More on scopes and masks is in
[scoped read access](scoped-read-access.md).

## 7. Before production

- Use separate Logbird projects for development and production.
- Set `on_drop`, or watch the `logbird` logger. Drops are otherwise easy to miss.
- Look at a few stored events. Turn on the personal data detectors or add `paths` if they hold more than you want.
- Stop Logbird once in a test environment. The app must keep working, history must show an error, and the outbox must
  empty itself when Logbird is back.
- Call `outbox.prune(...)` on a schedule.

## When something is missing

| You see | Look at |
| --- | --- |
| Nothing in the console | The `logbird` logger. `ingest_http_error, HTTP 401` means the key is wrong |
| `options_invalid` at startup | The endpoint. It must use `https`, except on this machine |
| Outbox rows stay `pending` | Is the outbox process running? `last_error` in the table has the reason |
| Outbox rows are `rejected` | `reject_code` in the table. `duplicate_id_conflict` means that the id already belongs to another event |
| `transaction_required` | `enqueue` was called outside `transaction.atomic()`, or on an autocommit connection |
| Events without an actor | `capture_failed` in the log means that your actor or tenant function raised |
