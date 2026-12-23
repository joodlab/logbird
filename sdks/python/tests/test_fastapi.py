"""The FastAPI integration, through the example API and a real PostgreSQL database."""

import time
from collections.abc import Iterator
from typing import Any

import pytest
from fastapi.testclient import TestClient
from invoices_api import ApiSession, Base, Invoice, create_app, create_tables, token_hash
from sqlalchemy import Engine, create_engine, text
from sqlalchemy.orm import Session

from logbird.sqlalchemy import SqlAlchemyOutbox

from .conftest import Logbird, Stub

ANA, OMAR = ({"Authorization": f"Bearer fictional-{name}"} for name in ("ana", "omar"))


@pytest.fixture
def engine(database_url: str) -> Iterator[Engine]:
    engine = create_engine(database_url.replace("postgresql:", "postgresql+psycopg:"))
    with engine.begin() as connection:
        connection.execute(text("DROP TABLE IF EXISTS logbird_outbox"))
        Base.metadata.drop_all(connection)
    create_tables(engine)
    with Session(engine) as session, session.begin():
        for number, (name, tenant) in enumerate((("ana", "t1"), ("omar", "t2")), start=1):
            session.add(ApiSession(token_hash=token_hash(f"fictional-{name}"), user_id=name, tenant_id=tenant))
            session.add(Invoice(id=number, tenant_id=tenant, total=10))
    yield engine
    engine.dispose()


def client_for(engine: Engine, endpoint: str) -> TestClient:
    return TestClient(
        create_app(engine, endpoint=endpoint, ingest_key="lb_ingest_fictional", read_key="lb_read_fictional")
    )


@pytest.fixture
def api(engine: Engine, stub: Stub, logbird: Logbird) -> Iterator[TestClient]:
    with client_for(engine, stub.url) as client:
        yield client


def wait_for(condition: Any) -> None:
    deadline = time.monotonic() + 10
    while not condition():
        assert time.monotonic() < deadline
        time.sleep(0.01)


def test_the_background_worker_sends_the_committed_event(api: TestClient, logbird: Logbird) -> None:
    trace = "4bf92f3577b34da6a3ce929d0e0e4736"
    forged = {"actor": {"id": "someone"}, "tenant": {"id": "t2"}}
    headers = {**ANA, "traceparent": f"00-{trace}-00f067aa0ba902b7-01"}
    answer = api.post("/invoices/1/send", headers=headers, json=forged).json()
    wait_for(lambda: logbird.events)
    event = logbird.events[answer["eventId"]]
    assert event["actor"] == {"type": "user", "id": "ana"}
    assert event["tenant"] == {"id": "t1"}
    assert event["changes"] == [{"field": "status", "before": "draft", "after": "sent"}]
    assert event["context"]["traceId"] == trace


def test_another_tenant_sees_and_changes_nothing(api: TestClient, logbird: Logbird) -> None:
    api.post("/invoices/1/send", headers=ANA)
    wait_for(lambda: logbird.events)
    assert api.post("/invoices/1/send", headers=OMAR).status_code == 404
    assert api.get("/invoices/1/history", headers=OMAR).status_code == 404
    assert api.get("/invoices/2/history", headers=OMAR).json() == {"events": [], "more": False}
    [event] = api.get("/invoices/1/history", headers=ANA).json()["events"]
    assert event["action"] == "invoice.send"


def test_an_unauthenticated_request_records_nothing(api: TestClient, stub: Stub) -> None:
    for headers in ({}, {"Authorization": "Bearer unknown"}):
        assert api.post("/invoices/1/send", headers=headers).status_code == 401
        assert api.post("/history-token", headers=headers).status_code == 401
    assert not stub.requests


def test_the_embed_token(api: TestClient) -> None:
    response = api.post("/history-token", headers=ANA)
    assert response.json()["scope"] == {"tenantId": "t1", "mask": ["ip", "user_agent", "actor_email"]}
    assert response.headers["cache-control"] == "no-store"


def test_a_refused_action_is_recorded_from_memory(api: TestClient, logbird: Logbird) -> None:
    api.post("/invoices/1/send", headers=ANA)
    assert api.post("/invoices/1/send", headers=ANA).status_code == 409
    wait_for(lambda: len(logbird.events) == 2)
    denied = [event for event in logbird.events.values() if event.get("outcome") == "denied"]
    assert [(event["actor"]["id"], event["tenant"]["id"]) for event in denied] == [("ana", "t1")]


def test_a_failed_commit_leaves_neither(
    engine: Engine, stub: Stub, logbird: Logbird, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fail(_: Session) -> None:
        raise RuntimeError("Fictional failure before the commit")

    app = client_for(engine, stub.url).app
    with TestClient(app, raise_server_exceptions=False) as api:
        with monkeypatch.context() as patch:
            patch.setattr(Session, "commit", fail)
            assert api.post("/invoices/1/send", headers=ANA).status_code == 500
        assert api.get("/invoices/1/history", headers=ANA).json()["events"] == []
    with Session(engine) as session:
        assert session.get_one(Invoice, 1).status == "draft"
        assert session.execute(text("SELECT count(*) FROM logbird_outbox")).scalar_one() == 0


def test_an_unreachable_logbird(engine: Engine, stub: Stub, logbird: Logbird) -> None:
    with client_for(engine, "http://127.0.0.1:9") as api:
        assert api.post("/invoices/1/send", headers=ANA).status_code == 200
        assert api.get("/invoices/1/history", headers=ANA).status_code == 503
        wait_for(lambda: attempts(engine))
    # A later process sends what the first one could not.
    with engine.begin() as connection:
        connection.execute(text("UPDATE logbird_outbox SET available_at = now()"))
    SqlAlchemyOutbox(engine, endpoint=stub.url, ingest_key="k").drain()
    assert len(logbird.events) == 1


def attempts(engine: Engine) -> int:
    with engine.connect() as connection:
        return int(
            connection.execute(text("SELECT max(attempts) FROM logbird_outbox WHERE lease_token IS NULL")).scalar() or 0
        )
