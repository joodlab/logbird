"""Against a running Logbird server. Skipped without LOGBIRD_IT_ENDPOINT, LOGBIRD_IT_INGEST_KEY and LOGBIRD_IT_READ_KEY.

`sdks/dotnet/tests/integration/fixture.ts` creates a fictional project on a local server and writes these variables.
"""

import json
import os
import time
import urllib.request
from collections.abc import Callable, Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TypeVar

import pytest
from fastapi.testclient import TestClient
from invoices_api import ApiSession, Invoice, create_app, create_tables, token_hash
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from logbird import EVERYTHING, Audit, Drop, Logbird, Reader, Target, changes_between, trail_query, uuid7
from logbird._http import Endpoint
from logbird.delivery import Delivered, Rejected, deliver
from logbird.events import PreparedEvent, Preparer
from logbird.sqlalchemy import SqlAlchemyOutbox

from .test_client import GOLDEN

ENDPOINT, INGEST_KEY, READ_KEY = LIVE = tuple(
    os.environ.get(f"LOGBIRD_IT_{name}", "") for name in ("ENDPOINT", "INGEST_KEY", "READ_KEY")
)
pytestmark = pytest.mark.skipif(not all(LIVE), reason="LOGBIRD_IT_* is not set")
ATTRIBUTION = Path(__file__).parents[3] / "packages/clickhouse/migrations/014_change_attribution.sql"
START = datetime.now(UTC) - timedelta(hours=1)
T = TypeVar("T")


@pytest.fixture
def reader() -> Reader:
    return Reader(ENDPOINT, READ_KEY)


@pytest.fixture
def drops() -> list[Drop]:
    return []


@pytest.fixture
def client(drops: list[Drop]) -> Iterator[Logbird]:
    with Logbird(ENDPOINT, INGEST_KEY, on_drop=drops.append) as client:
        yield client


def eventually(read: Callable[[], T]) -> T:
    """A stored event can take a moment to become searchable."""
    deadline = time.monotonic() + 20
    while not (result := read()):
        assert time.monotonic() < deadline
        time.sleep(0.2)
    return result


def test_a_round_trip(client: Logbird, reader: Reader, drops: list[Drop]) -> None:
    tenant, invoice = f"t-{uuid7()}", f"inv-{uuid7()}"
    audit = Audit(client, actor={"type": "user", "id": 42, "name": "Fictional"}, tenant={"id": tenant})
    event_id = audit.record(
        "invoice.updated",
        targets=[{"type": "invoice", "id": invoice}],
        changes=changes_between(
            {"status": "draft", "password": "fictional-secret"},
            {"status": "sent", "password": "fictional-other"},
            record={"type": "invoice", "id": invoice},
            commit={"state": "committed", "id": "tx-1"},
        ),
    )
    client.flush()
    assert event_id
    assert not drops
    query = trail_query(target=("invoice", invoice), actor=42, tenant=tenant)
    [found] = eventually(lambda: reader.search(query, start=START).events)
    assert (found["id"], found["actor"]["id"], found["tenant"]["id"]) == (event_id, "42", tenant)
    assert found["sdk"].startswith("python/")
    assert [(change["field"], change["before"], change["after"]) for change in found["changes"]] == [
        ("status", "draft", "sent"),
        ("password", "[redacted]", "[redacted]"),
    ]
    detail = reader.get(event_id)
    assert detail
    assert detail.payload
    assert detail.payload["changes"][0]["record"] == {"type": "invoice", "id": invoice}
    assert detail.payload["changes"][0]["commit"] == {"state": "committed", "id": "tx-1"}
    assert "fictional-" not in json.dumps(detail.payload)
    assert [event["id"] for event in reader.iterate(query, start=START)] == [event_id]


@pytest.mark.skipif(
    not (ATTRIBUTION.exists() or os.environ.get("LOGBIRD_IT_CHANGE_ATTRIBUTION")),
    reason="The server has no migration 014_change_attribution.sql",
)
def test_search_returns_the_record_and_commit_of_each_change(client: Logbird, reader: Reader) -> None:
    ours, theirs = f"room-{uuid7()}", f"room-{uuid7()}"
    changes = [
        *changes_between(
            {"state": "dirty"},
            {"state": "clean"},
            record={"type": "room", "id": ours, "version": 8},
            commit={"state": "committed", "id": "tx-1"},
        ),
        *changes_between({"state": "busy"}, {"state": "dirty"}, record={"type": "room", "id": theirs}),
    ]
    targets: list[Target] = [{"type": "room", "id": ours}, {"type": "room", "id": theirs}]
    event_id = client.track({"action": "room.swapped", "targets": targets, "changes": changes})
    client.flush()
    room = trail_query(target=("room", ours))
    [found] = eventually(lambda: reader.search(room, start=START).events)
    assert found["id"] == event_id
    assert [(change.get("record"), change.get("commit")) for change in found["changes"]] == [
        ({"type": "room", "id": ours, "version": "8"}, {"state": "committed", "id": "tx-1"}),
        ({"type": "room", "id": theirs}, None),
    ]
    # The field and its value have to be on the same change.
    assert reader.search(f'{room} change.after:"state:clean"', start=START).events
    assert reader.search(f'{room} change.after:"state:busy"', start=START).events == []


def test_typed_outcomes_of_one_request() -> None:
    prepare = Preparer()
    first = prepare({"action": "invoice.sent"})
    endpoint = Endpoint.parse(ENDPOINT, INGEST_KEY)
    assert deliver(endpoint, [first], timeout=30).outcomes == (Delivered(),)
    batch = [
        first,
        prepare({"action": "invoice.paid", "id": first.id}),
        # The SDK would not send this one.
        PreparedEvent(uuid7(), '{"action":5}'),
        prepare({"action": "invoice.sent"}),
    ]
    attempt = deliver(endpoint, batch, timeout=30)
    # The repeated event is accepted again, and the same id with other content is refused.
    assert attempt.outcomes == (
        Delivered(),
        Rejected("duplicate_id_conflict"),
        Rejected("invalid_event"),
        Delivered(),
    )
    assert attempt.failure is None


def test_a_refused_key_is_reported(drops: list[Drop]) -> None:
    with Logbird(ENDPOINT, "lb_ingest_fictional", on_drop=drops.append) as client:
        client.track({"action": "invoice.sent"})
    assert [(drop.reason, drop.status) for drop in drops] == [("http_error", 401)]


def test_a_replay_from_the_typescript_sdk_is_the_same_event(client: Logbird, drops: list[Drop]) -> None:
    """The text the TypeScript SDK sent, then the same event through Python. A difference would be a conflict."""
    for line in GOLDEN.read_text(encoding="utf-8").rstrip("\n").split("\n")[:5]:
        event_id, now = uuid7(), datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        golden = json.loads(line)
        typescript = line.replace(golden["id"], event_id).replace(golden["occurredAt"], now)
        request = urllib.request.Request(  # noqa: S310
            f"{ENDPOINT}/v1/events",
            f'{{"events":[{typescript}]}}'.encode(),
            {"Authorization": f"Bearer {INGEST_KEY}", "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=30) as response:  # noqa: S310
            assert json.load(response)["ids"] == [event_id]
        if golden["action"] == "numbers.checked":
            # Python writes these three differently from JavaScript.
            golden["metadata"] |= {"one": 1.0, "neg0": -0.0, "tiny": 0.0000001}
        client.track({**golden, "id": event_id, "occurredAt": now})
    client.flush()
    assert not drops


def test_logbird_enforces_the_scope(client: Logbird, reader: Reader) -> None:
    ours, theirs = f"t-{uuid7()}", f"t-{uuid7()}"
    ids: dict[tuple[str, str], str] = {}
    for tenant in (ours, theirs):
        for invoice in ("1", "2"):
            event_id = client.track(
                {
                    "action": "invoice.sent",
                    "tenant": {"id": tenant},
                    "targets": [{"type": "invoice", "id": invoice}],
                    "context": {"ip": "203.0.113.9"},
                }
            )
            assert event_id
            ids[tenant, invoice] = event_id
    client.flush()
    everything = f"({trail_query(tenant=ours)}) OR ({trail_query(tenant=theirs)})"
    eventually(lambda: len(reader.search(everything, start=START).events) == 4)

    whole_tenant = reader.scoped(ours, mask=["ip"])
    # Even a query that names the other tenant stays inside the scope.
    for query in (EVERYTHING, everything):
        found = whole_tenant.search(query, start=START).events
        assert {event["id"] for event in found} == {ids[ours, "1"], ids[ours, "2"]}
        assert {event["context"]["ip"] for event in found} == {""}
    assert whole_tenant.search(trail_query(tenant=theirs), start=START).events == []
    assert whole_tenant.get(ids[theirs, "1"]) is None
    masked = whole_tenant.get(ids[ours, "1"])
    assert masked
    assert masked.payload is None

    one_invoice = reader.scoped(ours, target=("invoice", 1))
    assert [event["id"] for event in one_invoice.search(EVERYTHING, start=START).events] == [ids[ours, "1"]]
    assert one_invoice.get(ids[ours, "2"]) is None


def test_the_horizon(client: Logbird, reader: Reader) -> None:
    client.track({"action": "invoice.sent"})
    client.flush()
    eventually(lambda: reader.horizon().oldest_event_at)
    assert reader.horizon().retention_days > 0


def test_the_outbox_and_the_fastapi_example(database_url: str) -> None:
    engine = create_engine(database_url.replace("postgresql:", "postgresql+psycopg:"))
    create_tables(engine)
    ours, theirs = f"t-{uuid7()}", f"t-{uuid7()}"
    with Session(engine) as session, session.begin():
        for number, tenant in enumerate((ours, theirs), start=1):
            session.add(ApiSession(token_hash=token_hash(tenant), user_id=f"user-{number}", tenant_id=tenant))
            session.add(Invoice(id=number, tenant_id=tenant, total=10))
    headers = [{"Authorization": f"Bearer {tenant}"} for tenant in (ours, theirs)]
    with TestClient(create_app(engine, endpoint=ENDPOINT, ingest_key=INGEST_KEY, read_key=READ_KEY)) as api:
        sent = api.post("/invoices/1/send", headers=headers[0]).json()
        [event] = eventually(lambda: api.get("/invoices/1/history", headers=headers[0]).json()["events"])
        assert event["id"] == sent["eventId"]
        assert api.get("/invoices/1/history", headers=headers[1]).status_code == 404
        assert api.get("/invoices/2/history", headers=headers[1]).json()["events"] == []

    outbox = SqlAlchemyOutbox(engine, endpoint=ENDPOINT, ingest_key=INGEST_KEY)
    with engine.connect() as connection:
        outbox.enqueue(connection, {"action": "invoice.sent"})
        connection.rollback()
        [event_id] = outbox.enqueue(
            connection, {"action": "invoice.sent", "metadata": {"password": "fictional-secret"}}
        )
        connection.commit()
    assert outbox.drain().delivered == 1
    # As if the answer had been lost: the same event is sent again.
    with engine.begin() as connection:
        connection.exec_driver_sql("UPDATE logbird_outbox SET state = 'pending' WHERE id = %(id)s", {"id": event_id})
    result = outbox.drain()
    assert (result.delivered, result.rejected, result.failure) == (1, 0, None)
    engine.dispose()
    detail = Reader(ENDPOINT, READ_KEY).get(event_id)
    assert detail
    assert detail.payload
    assert detail.payload["metadata"] == {"password": "[redacted]"}
