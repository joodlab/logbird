"""The outbox against a real PostgreSQL: an event exists if and only if the business write does."""

import asyncio
import threading
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any

import pytest
from invoices_api import Invoice, create_tables
from sqlalchemy import Engine, create_engine, text, update
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.orm import Session, defer

from logbird import LogbirdError
from logbird.outbox import outbox_table_sql
from logbird.sqlalchemy import SqlAlchemyOutbox, model_changes

from .conftest import Answer, Request, Stub, accept_all, receipt


@pytest.fixture(scope="module")
def database(database_url: str) -> Iterator[Engine]:
    engine = create_engine(database_url.replace("postgresql:", "postgresql+psycopg:"))
    create_tables(engine)
    yield engine
    engine.dispose()


@pytest.fixture
def engine(database: Engine) -> Engine:
    with database.begin() as connection:
        connection.execute(text("TRUNCATE logbird_outbox, invoices"))
        connection.execute(Invoice.__table__.insert(), [{"id": 1, "tenant_id": "t1", "total": Decimal("10.50")}])  # type: ignore[attr-defined]
    return database


@pytest.fixture
def outbox(engine: Engine, stub: Stub) -> SqlAlchemyOutbox:
    return SqlAlchemyOutbox(engine, endpoint=stub.url, ingest_key="lb_ingest_fictional")


def rows(engine: Engine, columns: str = "id, state") -> list[tuple[Any, ...]]:
    with engine.connect() as connection:
        return [tuple(row) for row in connection.execute(text(f"SELECT {columns} FROM logbird_outbox ORDER BY seq"))]  # noqa: S608


def due_now(engine: Engine) -> None:
    with engine.begin() as connection:
        connection.execute(text("UPDATE logbird_outbox SET available_at = now() WHERE state = 'pending'"))


def store(engine: Engine, outbox: SqlAlchemyOutbox, *ids: str, **fields: Any) -> None:
    with Session(engine) as session, session.begin():
        outbox.enqueue(session, *({"action": "invoice.sent", "id": event_id, **fields} for event_id in ids))


def test_the_event_and_the_write_commit_together(engine: Engine, outbox: SqlAlchemyOutbox, stub: Stub) -> None:
    with Session(engine) as session:
        invoice = session.get_one(Invoice, 1)
        invoice.status = "sent"
        event = {"action": "invoice.sent", "changes": model_changes(invoice, only=["status", "total"])}
        [event_id] = outbox.enqueue(session, event)
        # Other transactions see neither of them yet.
        assert outbox.drain().delivered == 0
        session.commit()
    result = outbox.drain()
    assert (result.delivered, result.stopped, result.failure) == (1, "empty", None)
    [sent] = stub.events
    assert (sent["id"], sent["changes"]) == (event_id, [{"field": "status", "before": "draft", "after": "sent"}])
    assert rows(engine) == [(event_id, "delivered")]
    assert outbox.drain().delivered == 0


def test_a_rollback_leaves_no_event(engine: Engine, outbox: SqlAlchemyOutbox, stub: Stub) -> None:
    with Session(engine) as session:
        session.get_one(Invoice, 1).status = "sent"
        outbox.enqueue(session, {"action": "invoice.sent"})
        session.rollback()
        assert session.get_one(Invoice, 1).status == "draft"
    outbox.drain()
    assert rows(engine) == []
    assert not stub.requests


def test_a_refused_event_fails_the_write(engine: Engine, outbox: SqlAlchemyOutbox) -> None:
    with pytest.raises(LogbirdError, match="event_too_large"), Session(engine) as session, session.begin():
        session.get_one(Invoice, 1).status = "sent"
        outbox.enqueue(session, {"action": "invoice.sent", "metadata": {"text": "x" * 300_000}})
    with Session(engine) as session:
        assert session.get_one(Invoice, 1).status == "draft"


def test_only_redacted_text_is_stored(engine: Engine, outbox: SqlAlchemyOutbox) -> None:
    store(
        engine,
        outbox,
        "e1",
        metadata={"password": "fictional-secret", "note": "Bearer fictional-0123456789-0123456789"},
    )
    [(body,)] = rows(engine, "body")
    assert "fictional" not in body


def test_an_id_is_used_once(engine: Engine, outbox: SqlAlchemyOutbox) -> None:
    event = {"action": "invoice.sent", "id": "e1", "occurredAt": "2026-01-01T00:00:00.000Z"}
    for _ in range(2):
        with engine.begin() as connection:
            assert outbox.enqueue(connection, event, event) == ["e1", "e1"]
    assert rows(engine) == [("e1", "pending")]
    with pytest.raises(LogbirdError, match="id_conflict"), engine.begin() as connection:
        outbox.enqueue(connection, {**event, "action": "invoice.paid"})
    with pytest.raises(LogbirdError, match="id_conflict"), engine.begin() as connection:
        outbox.enqueue(connection, {**event, "id": "e2"}, {**event, "id": "e2", "action": "invoice.paid"})
    assert rows(engine) == [("e1", "pending")]


def test_an_open_transaction_is_required(engine: Engine, outbox: SqlAlchemyOutbox) -> None:
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as connection:
        with pytest.raises(LogbirdError, match="transaction_required"):
            outbox.enqueue(connection, {"action": "invoice.sent"})
    assert rows(engine) == []


def test_partial_failure(engine: Engine, outbox: SqlAlchemyOutbox, stub: Stub) -> None:
    def answer(request: Request) -> Answer:
        ids = [event["id"] for event in request.body["events"]]
        if len(ids) == 1:
            return receipt(ids)
        details = {
            "accepted": 1,
            "ids": ["stored"],
            "rejected": [{"index": 1, "reason": "Fictional", "code": "invalid_event"}],
            "warnings": [{"index": 0, "code": "timestamp_clamped", "message": "Fictional"}],
            "indices": [2],
            "eventIds": ["open"],
        }
        return Answer(503, {"error": {"code": "ingest_pending", "details": details}})

    stub.handler = answer
    store(engine, outbox, "stored", "refused", "open")
    result = outbox.drain()
    assert (result.delivered, result.rejected, result.unsettled, result.stopped) == (1, 1, 1, "empty")
    assert result.failure
    assert result.failure.server_code == "ingest_pending"
    assert rows(engine, "id, state, warnings, reject_code, last_error, last_status") == [
        ("stored", "delivered", "timestamp_clamped", None, None, None),
        ("refused", "rejected", None, "invalid_event", None, None),
        ("open", "pending", None, None, "ingest_pending", 503),
    ]
    stats = outbox.stats()
    assert (stats.pending, stats.rejected) == (1, 1)
    assert stats.oldest_pending_at
    due_now(engine)
    assert outbox.drain().delivered == 1
    assert [event["id"] for event in stub.requests[1].body["events"]] == ["open"]

    assert outbox.resolve("refused", reason="Fictional review", corrected_by="stored")
    assert not outbox.resolve("refused", reason="Fictional review")
    assert outbox.stats() == type(stats)(0, None, 0)


def test_an_outage_delays_the_same_bytes(engine: Engine, outbox: SqlAlchemyOutbox, stub: Stub) -> None:
    stub.handler = lambda _: Answer(500, headers={"Retry-After": "60"})
    store(engine, outbox, "e1", "e2")
    result = outbox.drain()
    assert (result.unsettled, result.stopped) == (2, "failure")
    assert len(stub.requests) == 1
    # A minute as asked, and up to a quarter more so that not everything comes back at once.
    assert all(50 < wait <= 75 for (wait,) in rows(engine, "extract(epoch FROM available_at - now())"))
    # Nothing is due yet.
    assert outbox.drain().stopped == "empty"
    stub.handler = accept_all
    due_now(engine)
    assert outbox.drain().delivered == 2
    first, second = stub.requests
    assert first.body == second.body


def test_a_crash_after_sending_repeats_the_event_and_keeps_its_id(
    engine: Engine, outbox: SqlAlchemyOutbox, stub: Stub, monkeypatch: pytest.MonkeyPatch
) -> None:
    def crash(*_: object, **__: object) -> None:
        raise KeyboardInterrupt

    store(engine, outbox, "e1")
    with monkeypatch.context() as patch:
        patch.setattr(outbox, "_settle", crash)
        with pytest.raises(KeyboardInterrupt):
            outbox.drain()
    # The lease keeps other workers away until it runs out.
    assert outbox.drain().delivered == 0
    due_now(engine)
    assert outbox.drain().delivered == 1
    assert [event["id"] for event in stub.events] == ["e1", "e1"]
    assert stub.events[0] == stub.events[1]


def test_a_late_receipt_counts_and_a_late_failure_does_not(
    engine: Engine, outbox: SqlAlchemyOutbox, stub: Stub
) -> None:
    def overtaken(answer: Answer) -> Any:
        def handler(request: Request) -> Answer:
            # Another worker takes over while this one still waits for its answer.
            with engine.begin() as connection:
                connection.execute(text("UPDATE logbird_outbox SET lease_token = 'other' WHERE state = 'pending'"))
            return answer if answer.status != 202 else accept_all(request)

        return handler

    store(engine, outbox, "e1")
    stub.handler = overtaken(Answer(500))
    outbox.drain()
    assert rows(engine, "state, lease_token, last_error") == [("pending", "other", None)]
    due_now(engine)
    stub.handler = overtaken(Answer(202))
    outbox.drain()
    assert rows(engine, "state, lease_token") == [("delivered", None)]


def test_workers_share_a_backlog(engine: Engine, outbox: SqlAlchemyOutbox, stub: Stub) -> None:
    ids = [f"e{number}" for number in range(200)]
    store(engine, outbox, *ids)
    small = [SqlAlchemyOutbox(engine, endpoint=stub.url, ingest_key="k", batch_size=10) for _ in range(4)]
    threads = [threading.Thread(target=worker.drain) for worker in small]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(event["id"] for event in stub.events) == sorted(ids)
    assert {state for (state,) in rows(engine, "state")} == {"delivered"}


def test_a_proxy_limit_shrinks_the_batch(engine: Engine, outbox: SqlAlchemyOutbox, stub: Stub) -> None:
    stub.handler = lambda request: accept_all(request) if len(request.body["events"]) <= 3 else Answer(413)
    store(engine, outbox, *"abcdefghij")
    result = outbox.drain()
    assert (result.delivered, result.stopped) == (10, "empty")


def test_a_poisonous_event_ends_up_alone(engine: Engine, outbox: SqlAlchemyOutbox, stub: Stub) -> None:
    def answer(request: Request) -> Answer:
        return Answer(400) if any(event["id"] == "bad" for event in request.body["events"]) else accept_all(request)

    stub.handler = answer
    store(engine, outbox, "good", "bad", "fine")
    for _ in range(3):
        due_now(engine)
        assert outbox.drain().delivered == 0
    due_now(engine)
    # Sent one by one now. The bad event waits for its next attempt while the others go on.
    assert outbox.drain().delivered == 1
    assert outbox.drain().delivered == 1
    assert rows(engine) == [("good", "delivered"), ("bad", "pending"), ("fine", "delivered")]


def test_the_worker_survives_failures_and_stops(engine: Engine, outbox: SqlAlchemyOutbox, stub: Stub) -> None:
    broken = SqlAlchemyOutbox(engine, endpoint=stub.url, ingest_key="k", table="missing_table")
    with pytest.raises(Exception, match="missing_table"):
        broken.stats()
    stop = threading.Event()
    threads = [threading.Thread(target=box.run, args=[stop], kwargs={"interval": 0.01}) for box in (broken, outbox)]
    for thread in threads:
        thread.start()
    store(engine, outbox, "e1")
    while rows(engine) != [("e1", "delivered")]:
        assert all(thread.is_alive() for thread in threads)
    stop.set()
    for thread in threads:
        thread.join(5)
        assert not thread.is_alive()


def test_prune_deletes_old_receipts_only(engine: Engine, outbox: SqlAlchemyOutbox, stub: Stub) -> None:
    store(engine, outbox, "old")
    outbox.drain()
    store(engine, outbox, "waiting")
    assert outbox.prune(datetime.now(UTC) - timedelta(days=1)) == 0
    assert outbox.prune(datetime.now(UTC) + timedelta(days=1)) == 1
    assert rows(engine) == [("waiting", "pending")]


def test_an_async_session(engine: Engine, outbox: SqlAlchemyOutbox, stub: Stub) -> None:
    async def write() -> None:
        async_engine = create_async_engine(engine.url)
        async with AsyncSession(async_engine) as session:
            (await session.get_one(Invoice, 1)).status = "sent"
            await session.run_sync(lambda sync: outbox.enqueue(sync, {"action": "invoice.sent", "id": "e1"}))
            await session.rollback()
            await session.run_sync(lambda sync: outbox.enqueue(sync, {"action": "invoice.sent", "id": "e2"}))
            await session.commit()
        await async_engine.dispose()

    # psycopg cannot use the default event loop of Windows.
    with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
        runner.run(write())
    outbox.drain()
    assert [event["id"] for event in stub.events] == ["e2"]


def test_model_changes(engine: Engine) -> None:
    with Session(engine) as session:
        new = Invoice(id=2, tenant_id="t1", status="draft", total=Decimal("1.00"))
        session.add(new)
        assert model_changes(new, only=["status", "total"]) == [
            {"field": "status", "after": "draft"},
            {"field": "total", "after": "1.00"},
        ]
        session.flush()
        assert model_changes(new, only=["status"]) == []
        new.total = Decimal("2.00")
        assert model_changes(new, only=["total"]) == [{"field": "total", "before": "1.00", "after": "2.00"}]
        invoice = session.get_one(Invoice, 1)
        session.delete(invoice)
        assert model_changes(invoice, only=["status"]) == [{"field": "status", "before": "draft"}]


def test_model_changes_never_guess_an_old_value(engine: Engine) -> None:
    with Session(engine) as session:
        invoice = session.get_one(Invoice, 1, options=[defer(Invoice.status)])
        invoice.status = "sent"
        with pytest.raises(ValueError, match="was not loaded"):
            model_changes(invoice, only=["status"])
        session.execute(update(Invoice).values(status="void"))


def test_a_disabled_outbox_stores_nothing(engine: Engine) -> None:
    disabled = SqlAlchemyOutbox(engine, endpoint="", ingest_key="", enabled=False)
    with engine.begin() as connection:
        assert disabled.enqueue(connection, {"action": "a", "id": "e1"}) == ["e1"]
        with pytest.raises(LogbirdError, match="event_invalid"):
            disabled.enqueue(connection, {"action": ""})
    assert disabled.drain().stopped == "empty"
    assert rows(engine) == []


def test_table_names() -> None:
    assert outbox_table_sql("audit.events")[0].startswith('CREATE TABLE "audit"."events" (')
    for name in ('x"; DROP TABLE invoices; --', "Upper", "a.b.c", ""):
        with pytest.raises(LogbirdError, match="options_invalid"):
            outbox_table_sql(name)
