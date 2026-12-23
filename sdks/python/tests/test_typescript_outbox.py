"""One outbox table shared with `@logbird/outbox`: what either SDK stores, the other one can send.

Needs PostgreSQL, Node and the TypeScript package with its dependencies installed. The package is taken from this
checkout, or from the folder in LOGBIRD_TEST_TYPESCRIPT_OUTBOX. Skipped without them.
"""

import json
import os
import shutil
import subprocess
import threading
from collections import Counter
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import Engine, create_engine, text

from logbird import Reader, uuid7
from logbird.outbox import outbox_table_sql
from logbird.sqlalchemy import SqlAlchemyOutbox

from .conftest import Answer, Request, Stub, accept_all, receipt

REPOSITORY = Path(__file__).parents[3]
PACKAGE = Path(os.environ.get("LOGBIRD_TEST_TYPESCRIPT_OUTBOX") or REPOSITORY / "packages/integrations/outbox")
NODE = shutil.which("node")
LIVE = tuple(os.environ.get(f"LOGBIRD_IT_{name}", "") for name in ("ENDPOINT", "INGEST_KEY", "READ_KEY"))
pytestmark = [
    pytest.mark.skipif(not (PACKAGE / "src/index.ts").exists(), reason="The TypeScript outbox is not here"),
    pytest.mark.skipif(not NODE, reason="Node is not installed"),
]
BOTH_WAYS = pytest.mark.parametrize(("author", "sender"), [("typescript", "python"), ("python", "typescript")])

EVENT: dict[str, Any] = {
    "action": "invoice.sent",
    "actor": {"type": "user", "id": "42", "name": "لينا 🪴"},
    "tenant": {"id": "t1"},
    "targets": [{"type": "invoice", "id": "7"}],
    "changes": [
        {
            "field": "total",
            "before": 10.5,
            "after": 9007199254740991,
            "record": {"type": "invoice", "id": "7", "version": 3},
            "commit": {"state": "committed", "id": "tx-1"},
        },
        {"field": "password", "before": "fictional-old", "after": "fictional-new"},
    ],
    "metadata": {"api_key": "fictional-key", "note": "Bearer fictional-0123456789-0123456789", "empty": {}, "no": None},
}


def agent(request: Request) -> str:
    return request.headers["x-logbird-sdk"].split("/")[0]


class TypeScript:
    """The TypeScript outbox in a Node process of its own."""

    def __init__(self, database: str, endpoint: str, key: str, read_key: str = "") -> None:
        assert NODE
        values = {"PACKAGE": str(PACKAGE), "DATABASE": database, "ENDPOINT": endpoint, "KEY": key, "READ_KEY": read_key}
        self._process = subprocess.Popen(  # noqa: S603
            [NODE, "--import", "tsx", str(Path(__file__).with_name("typescript_outbox.mjs"))],
            cwd=PACKAGE,
            env={**os.environ, **{f"OUTBOX_{name}": value for name, value in values.items()}},
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )

    def __call__(self, name: str, *values: object) -> Any:
        assert self._process.stdin
        assert self._process.stdout
        self._process.stdin.write(json.dumps([name, *values]) + "\n")
        self._process.stdin.flush()
        answer = json.loads(self._process.stdout.readline())
        assert "error" not in answer, answer
        return answer.get("value")

    def close(self) -> None:
        self._process.communicate(timeout=20)


class Shared:
    """Both SDKs on one table."""

    def __init__(self, engine: Engine, url: str, endpoint: str, key: str, read_key: str = "") -> None:
        self.engine = engine
        self.python = SqlAlchemyOutbox(engine, endpoint=endpoint, ingest_key=key, batch_size=10)
        self.typescript = TypeScript(url, endpoint, key, read_key)

    def enqueue(self, author: str, event: dict[str, Any], end: str = "COMMIT") -> str:
        if author == "typescript":
            return str(self.typescript("enqueue", event, end))
        with self.engine.connect() as connection:
            [event_id] = self.python.enqueue(connection, event)
            connection.exec_driver_sql(end)
        return event_id

    def drain(self, sender: str) -> tuple[int, int, int]:
        """Delivered, rejected, unsettled."""
        if sender == "python":
            result = self.python.drain()
            return result.delivered, result.rejected, result.unsettled
        summary = self.typescript("drain")
        return summary["delivered"], summary["rejected"], summary["unsettled"]

    def row(self, event_id: str, columns: str) -> tuple[Any, ...]:
        with self.engine.connect() as connection:
            query = text(f"SELECT {columns} FROM logbird_outbox WHERE id = :id")  # noqa: S608
            return tuple(connection.execute(query, {"id": event_id}).one())

    def due_now(self) -> None:
        with self.engine.begin() as connection:
            connection.exec_driver_sql("UPDATE logbird_outbox SET available_at = now() WHERE state = 'pending'")


@pytest.fixture(scope="module")
def database(database_url: str) -> Iterator[tuple[Engine, str]]:
    engine = create_engine(database_url.replace("postgresql:", "postgresql+psycopg:"))
    with engine.begin() as connection:
        for statement in outbox_table_sql():
            connection.exec_driver_sql(statement)
    yield engine, database_url
    engine.dispose()


@pytest.fixture
def shared(database: tuple[Engine, str], stub: Stub) -> Iterator[Shared]:
    engine, url = database
    with engine.begin() as connection:
        connection.exec_driver_sql("TRUNCATE logbird_outbox")
    shared = Shared(engine, url, stub.url, "lb_ingest_fictional")
    yield shared
    shared.typescript.close()


def test_both_create_the_same_table(shared: Shared) -> None:
    columns = text("""SELECT attnum, attname, format_type(atttypid, atttypmod), attnotnull, attidentity::text,
        pg_get_expr(adbin, adrelid) FROM pg_attribute LEFT JOIN pg_attrdef ON adrelid = attrelid AND adnum = attnum
        WHERE attrelid = to_regclass(:schema || '.logbird_outbox') AND attnum > 0 ORDER BY 1""")
    constraints = text("""SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
        WHERE conrelid = to_regclass(:schema || '.logbird_outbox') ORDER BY 1""")
    indexes = text("""SELECT indexname, replace(indexdef, :schema || '.', '') FROM pg_indexes
        WHERE schemaname = :schema ORDER BY 1""")
    with shared.engine.begin() as connection:
        connection.exec_driver_sql("CREATE SCHEMA by_python")
        connection.exec_driver_sql("CREATE SCHEMA by_typescript")
        for statement in outbox_table_sql("by_python.logbird_outbox"):
            connection.exec_driver_sql(statement)
        connection.exec_driver_sql(shared.typescript("schema", "by_typescript.logbird_outbox"))
        for query in (columns, constraints, indexes):
            python, typescript = (
                connection.execute(query, {"schema": schema}).all() for schema in ("by_python", "by_typescript")
            )
            assert len(python) > 2
            assert python == typescript


@BOTH_WAYS
def test_every_attempt_of_either_sends_what_was_stored(shared: Shared, stub: Stub, author: str, sender: str) -> None:
    rolled_back = shared.enqueue(author, EVENT, "ROLLBACK")
    event_id = shared.enqueue(author, EVENT)
    body, state = shared.row(event_id, "body, state")
    assert state == "pending"
    assert "fictional" not in body
    sent = json.loads(body)
    assert (sent["id"], sent["actor"], sent["changes"][0]) == (event_id, EVENT["actor"], EVENT["changes"][0])
    assert sent["changes"][1] == {"field": "password", "before": "[redacted]", "after": "[redacted]"}

    # The answers to the first two attempts are lost. The author itself makes the second one.
    stub.handler = lambda _: Answer(500)
    assert shared.drain(sender) == (0, 0, 1)
    shared.due_now()
    assert shared.drain(author) == (0, 0, 1)
    assert shared.row(event_id, "state, attempts, last_status") == ("pending", 2, 500)
    stub.handler = accept_all
    shared.due_now()
    assert shared.drain(sender) == (1, 0, 0)
    # Sent once more after it was delivered, as a repair does.
    assert shared.typescript("requeue", event_id) == [event_id]
    assert shared.drain(sender) == (1, 0, 0)

    assert [request.raw for request in stub.requests] == [f'{{"events":[{body}]}}'.encode()] * 4
    assert [agent(request) for request in stub.requests] == [sender, author, sender, sender]
    assert shared.row(event_id, "body, state, attempts") == (body, "delivered", 4)
    assert shared.typescript("get", event_id)["state"] == "delivered"
    assert shared.typescript("get", rolled_back) is None
    assert shared.python.stats().pending == 0


@BOTH_WAYS
def test_a_partial_answer_means_the_same_to_both(shared: Shared, stub: Stub, author: str, sender: str) -> None:
    stored, refused, opened = (shared.enqueue(author, {**EVENT, "id": name}) for name in ("stored", "refused", "open"))

    def answer(request: Request) -> Answer:
        ids = [event["id"] for event in request.body["events"]]
        if len(ids) == 1:
            return receipt(ids)
        details = {
            "accepted": 1,
            "ids": [stored],
            "rejected": [{"index": 1, "reason": "Fictional", "code": "invalid_event"}],
            "warnings": [{"index": 0, "code": "changes_truncated", "reason": "Fictional"}],
            "indices": [2],
            "eventIds": [opened],
        }
        return Answer(503, {"error": {"code": "ingest_pending", "details": details}})

    stub.handler = answer
    assert shared.drain(sender) == (1, 1, 1)
    columns = "state, reject_code, last_error, last_status, warnings, lease_token"
    assert [shared.row(event_id, columns) for event_id in (stored, refused, opened)] == [
        ("delivered", None, None, None, "changes_truncated", None),
        ("rejected", "invalid_event", None, None, None, None),
        ("pending", None, "ingest_pending", 503, None, None),
    ]
    # Both see the refused event, and neither sends it again.
    assert shared.python.stats().rejected == 1
    assert "events_rejected" in json.dumps(shared.typescript("health"))
    shared.due_now()
    assert shared.drain(author) == (1, 0, 0)
    assert [event["id"] for event in stub.requests[-1].body["events"]] == [opened]
    # A repair by one of them settles it for the other.
    corrected = shared.typescript("correct", refused, {**EVENT, "action": "invoice.resent"})
    assert shared.python.stats().rejected == 0
    assert not shared.python.resolve(refused, reason="Fictional")
    assert shared.drain("python") == (1, 0, 0)
    assert stub.events[-1]["id"] == corrected
    assert stub.events[-1]["context"]["parentEventId"] == refused


@BOTH_WAYS
def test_a_lease_of_one_holds_for_the_other(shared: Shared, stub: Stub, author: str, sender: str) -> None:
    shared.enqueue(author, EVENT)
    during: list[tuple[int, int, int]] = []

    def answer(request: Request) -> Answer:
        during.append(shared.drain(author))
        return accept_all(request)

    stub.handler = answer
    assert shared.drain(sender) == (1, 0, 0)
    assert (during, len(stub.requests)) == ([(0, 0, 0)], 1)


def test_both_can_send_at_the_same_time(shared: Shared, stub: Stub) -> None:
    for number in range(60):
        shared.enqueue("python" if number % 2 else "typescript", {**EVENT, "id": f"e{number}"})
    both_started, seen = threading.Barrier(2, timeout=10), set[str]()

    def answer(request: Request) -> Answer:
        # The first request of each one waits for the other's, so that they overlap.
        if (name := agent(request)) not in seen:
            seen.add(name)
            both_started.wait()
        return accept_all(request)

    stub.handler = answer
    results: list[tuple[int, int, int]] = []
    workers = [threading.Thread(target=lambda s=s: results.append(shared.drain(s))) for s in ("python", "typescript")]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join()
    assert sum(delivered for delivered, _, _ in results) == 60
    assert all(delivered for delivered, _, _ in results)
    assert set(Counter(event["id"] for event in stub.events).values()) == {1}


@pytest.mark.skipif(not all(LIVE), reason="LOGBIRD_IT_* is not set")
@BOTH_WAYS
def test_a_server_stores_one_event(database: tuple[Engine, str], author: str, sender: str) -> None:
    endpoint, ingest_key, read_key = LIVE
    engine, url = database
    with engine.begin() as connection:
        connection.exec_driver_sql("TRUNCATE logbird_outbox")
    shared = Shared(engine, url, endpoint, ingest_key, read_key)
    try:
        event_id = shared.enqueue(author, {**EVENT, "id": uuid7()})
        assert shared.drain(sender) == (1, 0, 0)
        # Sent again by the other one. Different content under the same id would be refused.
        assert shared.typescript("requeue", event_id) == [event_id]
        assert shared.drain(author) == (1, 0, 0)
        # The TypeScript outbox reads the event back and compares it with the row.
        report = shared.typescript("reconcile")
        assert (report["checked"], report["matched"]) == (1, 1), report
        [body] = shared.row(event_id, "body")
    finally:
        shared.typescript.close()
    detail = Reader(endpoint, read_key).get(event_id)
    assert detail
    assert detail.payload == json.loads(body)
    assert "fictional" not in json.dumps(detail.payload)
