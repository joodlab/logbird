"""The in-memory client: what it sends, retries, reports and gives up."""

import gc
import json
import logging
import subprocess
import sys
import threading
import time
from datetime import UTC, datetime, timedelta, timezone
from decimal import Decimal
from enum import Enum
from pathlib import Path
from typing import Any
from uuid import UUID

import pytest

from logbird import Drop, IngestWarning, Logbird, LogbirdError, Redaction

from .conftest import Answer, Request, Stub, accept_all, receipt

GOLDEN = Path(__file__).parents[2] / "dotnet/tests/Logbird.Tests/Fixtures/typescript-envelope.golden.txt"


class Log:
    def __init__(self) -> None:
        self.errors: list[LogbirdError] = []
        self.drops: list[Drop] = []
        self.warnings: list[IngestWarning] = []

    def client(self, stub: Stub, **options: Any) -> Logbird:
        given = {"flush_interval": 0.01, "max_retries": 1, "shutdown_timeout": 5.0, **options}
        return Logbird(
            stub.url,
            "lb_ingest_fictional",
            on_error=self.errors.append,
            on_drop=self.drops.append,
            on_warning=self.warnings.append,
            **given,
        )


@pytest.fixture
def log() -> Log:
    return Log()


def test_an_event_reaches_logbird(stub: Stub, log: Log) -> None:
    with log.client(stub, defaults={"source": "billing", "metadata": {"region": "a"}}) as client:
        event_id = client.track({"action": "invoice.sent", "metadata": {"plan": "pro"}})
        client.flush()
        [event] = stub.events
    assert event_id
    assert UUID(event_id).version == 7
    assert event.pop("occurredAt").endswith("Z")
    assert event == {
        "id": event_id,
        "action": "invoice.sent",
        "source": "billing",
        "metadata": {"region": "a", "plan": "pro"},
        "context": {},
    }
    assert not log.drops
    assert not log.errors


def test_the_same_event_as_the_typescript_sdk(stub: Stub, log: Log) -> None:
    """Logbird fingerprints the parsed event, so a replay from another SDK must parse to the same document."""
    golden = [json.loads(line) for line in GOLDEN.read_text(encoding="utf-8").rstrip("\n").split("\n")]
    # Empty objects are what the SDK adds by itself.
    inputs = [{key: value for key, value in event.items() if value != {}} for event in golden[:5]]
    # Non-finite numbers have no JSON form and become null in both SDKs.
    no_json_form = {"nan": float("nan"), "inf": float("inf"), "ninf": float("-inf")}
    inputs[3]["metadata"] = inputs[3]["metadata"] | no_json_form
    with log.client(stub) as client:
        for event in inputs:
            assert client.track(event)
    with log.client(stub, before_send=lambda _: {"id": golden[5]["id"], "action": "replaced.by.hook"}) as client:
        client.track({"action": "original.event"})

    def clear(event: dict[str, Any]) -> dict[str, Any]:
        del event["occurredAt"]
        event["source"] = None
        return event

    with log.client(stub, defaults={"source": "default-service"}, before_send=clear) as client:
        client.track({"id": golden[6]["id"], "action": "cleared.by.hook"})
    assert stub.events == golden


def test_values_become_json_in_the_callers_thread(stub: Stub, log: Log) -> None:
    class Status(Enum):
        SENT = "sent"

    metadata: dict[str, Any] = {
        "status": Status.SENT,
        "amount": Decimal("10.50"),
        "reference": UUID(int=1),
        "at": datetime(2026, 1, 2, tzinfo=UTC),
        "items": (1, 2),
    }
    with log.client(stub) as client:
        local = datetime(2026, 1, 2, 3, 4, 5, 678900, tzinfo=timezone(timedelta(hours=3)))
        client.track({"action": "invoice.sent", "occurredAt": local, "metadata": metadata})
        metadata["status"] = "changed later"
    [event] = stub.events
    assert event["occurredAt"] == "2026-01-02T00:04:05.678Z"
    assert event["metadata"] == {
        "status": "sent",
        "amount": "10.50",
        "reference": "00000000-0000-0000-0000-000000000001",
        "at": "2026-01-02T00:00:00+00:00",
        "items": [1, 2],
    }


@pytest.mark.parametrize(
    ("event", "reason"),
    [
        ({}, "invalid"),
        ({"action": " "}, "invalid"),
        ({"action": "a", "id": 5}, "invalid"),
        ({"action": "a", "id": "x" * 257}, "invalid"),
        ({"action": "a", "occurredAt": datetime(2026, 1, 1)}, "invalid"),
        ({"action": "a", "metadata": {"value": object()}}, "invalid"),
        ({"action": "a", "metadata": {"value": {1, 2}}}, "invalid"),
        ({"action": "a", "metadata": {"value": "x" * 300_000}}, "too_large"),
        ({"action": "a", "actor": {"id": {"nested": 1}}}, "redaction_failed"),
        (None, "invalid"),
    ],
)
def test_track_never_raises(stub: Stub, log: Log, event: Any, reason: str) -> None:
    with log.client(stub) as client:
        assert client.track(event) is None
        assert client.dropped == {reason: 1}
    [drop] = log.drops
    assert (drop.reason, drop.may_be_stored, drop.body) == (reason, False, None)
    assert not stub.requests


def test_an_endless_structure_is_refused(stub: Stub, log: Log) -> None:
    loop: dict[str, Any] = {}
    loop["loop"] = loop
    with log.client(stub) as client:
        assert client.track({"action": "a", "metadata": loop}) is None
    assert log.drops[0].reason == "too_deep"


def test_secrets_never_leave_the_process(stub: Stub, log: Log) -> None:
    redaction = Redaction(add_keys=["email"], paths=["metadata.guest.contact"])

    def add_secret(event: dict[str, Any]) -> dict[str, Any]:
        event["metadata"]["token"] = "fictional-from-hook"
        return event

    with log.client(stub, redaction=redaction, before_send=add_secret) as client:
        client.track(
            {
                "action": "guest.updated",
                "actor": {"type": "user", "id": "u1", "email": "guest@example.invalid"},
                "changes": [{"field": "password", "before": "fictional-old", "after": "fictional-new"}],
                "metadata": {"guest": {"contact": "fictional-contact"}},
            }
        )
    [event] = stub.events
    assert event["actor"]["id"] == "u1"
    text = json.dumps(event)
    assert "fictional" not in text
    assert "guest@" not in text


def test_a_hook_can_drop_an_event_and_its_failure_does(stub: Stub, log: Log) -> None:
    def hook(event: dict[str, Any]) -> None:
        if event["action"] == "broken":
            raise RuntimeError("fictional detail")

    with log.client(stub, before_send=hook) as client:
        client.track({"action": "noise"})
        client.track({"action": "broken"})
    assert [drop.reason for drop in log.drops] == ["filtered", "before_send_failed"]
    assert "fictional" not in str(log.errors[0])


def test_a_hook_cannot_change_the_defaults(stub: Stub, log: Log) -> None:
    def hook(event: dict[str, Any]) -> dict[str, Any]:
        event["actor"]["id"] += "!"
        event["metadata"]["list"].append(1)
        return event

    defaults = {"actor": {"type": "service", "id": "s"}, "metadata": {"list": []}}
    with log.client(stub, defaults=defaults, before_send=hook) as client:
        client.track({"action": "a"})
        client.track({"action": "a"})
    assert [(event["actor"]["id"], event["metadata"]) for event in stub.events] == [("s!", {"list": [1]})] * 2


def test_partial_failure_retries_only_what_is_open(stub: Stub, log: Log) -> None:
    def answer(request: Request) -> Answer:
        ids = [event["id"] for event in request.body["events"]]
        if len(ids) == 1:
            return receipt(ids)
        details = {
            "accepted": 1,
            "ids": ["stored"],
            "rejected": [{"index": 1, "reason": "Fictional", "code": "duplicate_id_conflict"}],
            "warnings": [{"index": 0, "code": "timestamp_clamped", "message": "Fictional"}],
            "indices": [2],
            "eventIds": ["open"],
        }
        return Answer(503, {"error": {"code": "ingest_pending", "details": details}}, {"Retry-After": "0"})

    stub.handler = answer
    with log.client(stub, max_retries=0, flush_interval=5) as client:
        for event_id in ("stored", "refused", "open"):
            client.track({"action": "a", "id": event_id})
        client.flush()
    assert [[event["id"] for event in request.body["events"]] for request in stub.requests] == [
        ["stored", "refused", "open"],
        ["open"],
    ]
    first, second = (request.body["events"][-1] for request in stub.requests)
    assert first == second
    [drop] = log.drops
    assert (drop.event_id, drop.reason, drop.code) == ("refused", "rejected", "duplicate_id_conflict")
    assert not drop.may_be_stored
    assert log.warnings == [IngestWarning("stored", "timestamp_clamped")]


def test_flush_reports_an_outage_and_keeps_the_events(stub: Stub, log: Log) -> None:
    stub.handler = lambda _: Answer(500, headers={"Retry-After": "0"})
    with log.client(stub) as client:
        event_id = client.track({"action": "a"})
        with pytest.raises(LogbirdError) as failure:
            client.flush()
        assert (failure.value.code, failure.value.status, failure.value.count) == ("ingest_http_error", 500, 1)
        assert client.queue_size == 1
        assert not log.drops
        stub.handler = accept_all
        client.flush()
    # The same id every time, so an attempt that was stored after all is not stored twice.
    assert {event["id"] for event in stub.events} == {event_id}


def test_a_refused_key_drops_the_events_and_says_so(stub: Stub, log: Log) -> None:
    stub.handler = lambda _: Answer(401)
    with log.client(stub) as client:
        event_id = client.track({"action": "a"})
        client.flush()
        assert client.dropped == {"http_error": 1}
    [drop] = log.drops
    assert (drop.event_id, drop.status, drop.may_be_stored) == (event_id, 401, False)
    assert drop.body
    assert json.loads(drop.body)["id"] == event_id
    assert len(stub.requests) == 1


def test_a_full_queue(stub: Stub, log: Log) -> None:
    release = threading.Event()

    def slow(request: Request) -> Answer:
        release.wait(5)
        return accept_all(request)

    stub.handler = slow
    for policy, lost in (("oldest", ["1"]), ("newest", ["3"])):
        release.clear()
        log.drops.clear()
        with log.client(stub, max_queue_size=2, batch_size=1, drop_policy=policy) as client:
            client.track({"action": "a", "id": "0"})
            while client.queue_size:
                time.sleep(0.001)
            tracked = [client.track({"action": "a", "id": event_id}) for event_id in "123"]
            release.set()
        assert [drop.event_id for drop in log.drops] == lost
        assert tracked == ["1", "2", None if policy == "newest" else "3"]


def test_close_reports_what_is_left(stub: Stub, log: Log) -> None:
    stub.handler = lambda _: Answer(500)
    client = log.client(stub, max_retries=5)
    client.track({"action": "a"})
    while not stub.requests:
        time.sleep(0.001)
    with pytest.raises(LogbirdError, match="shutdown_timeout"):
        client.close(timeout=0.05)
    client.close()
    assert client.track({"action": "late"}) is None
    assert [(drop.reason, drop.may_be_stored) for drop in log.drops] == [("shutdown", True), ("shutdown", False)]


def test_an_answer_after_the_close_is_not_reported_again(stub: Stub, log: Log) -> None:
    release = threading.Event()

    def late(_: Request) -> Answer:
        release.wait(5)
        return receipt([], [{"index": 0, "reason": "Fictional", "code": "invalid_event"}])

    stub.handler = late
    client = log.client(stub)
    client.track({"action": "a"})
    [worker] = [thread for thread in threading.enumerate() if thread.name == "logbird"]
    while not stub.requests:
        time.sleep(0.001)
    with pytest.raises(LogbirdError, match="shutdown_timeout"):
        client.close(timeout=0.05)
    release.set()
    worker.join(5)
    assert [drop.reason for drop in log.drops] == ["shutdown"]


def test_an_error_in_the_block_is_not_replaced(stub: Stub, log: Log) -> None:
    stub.handler = lambda _: Answer(500)
    with (
        pytest.raises(KeyError),
        log.client(stub, shutdown_timeout=0.0) as client,
    ):
        client.track({"action": "a"})
        raise KeyError
    assert log.drops[0].reason == "shutdown"


def test_a_failing_callback_changes_nothing(stub: Stub, caplog: pytest.LogCaptureFixture) -> None:
    stub.handler = lambda _: Answer(401)

    def on_drop(drop: Drop) -> None:
        client.track({"action": "audit.lost"})
        raise RuntimeError("fictional detail")

    client = Logbird(stub.url, "key", flush_interval=0.01, on_drop=on_drop)
    with caplog.at_level(logging.WARNING, "logbird"), client:
        client.track({"action": "a"})
        client.flush()
        assert client.dropped == {"http_error": 1, "callback_reentry": 1}
    assert "RuntimeError" in caplog.text
    assert "fictional" not in caplog.text


def test_batches_stay_below_five_megabytes(stub: Stub, log: Log) -> None:
    with log.client(stub, batch_size=1000, flush_interval=5) as client:
        for _ in range(30):
            client.track({"action": "a", "metadata": {"text": "x" * 200_000}})
        client.flush()
    assert len(stub.events) == 30
    assert all(int(request.headers["content-length"]) <= 5 * 1024 * 1024 for request in stub.requests)
    assert len(stub.requests) == 2


def test_many_threads(stub: Stub, log: Log) -> None:
    with log.client(stub) as client:
        threads = [
            threading.Thread(target=lambda: [client.track({"action": "a"}) for _ in range(100)]) for _ in range(8)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        client.flush()
    assert len({event["id"] for event in stub.events}) == 800


def test_a_disabled_client_needs_no_key() -> None:
    client = Logbird(enabled=False)
    assert client.track({"action": "a"}) is None
    client.flush()
    client.close()


def test_events_are_sent_at_interpreter_exit(stub: Stub) -> None:
    script = "import sys, logbird; logbird.Logbird(sys.argv[1], 'key', flush_interval=60).track({'action': 'last'})"
    # Without a reference to the client, its thread keeps it alive.
    subprocess.run([sys.executable, "-c", script, stub.url], check=True, timeout=30)  # noqa: S603
    assert [event["action"] for event in stub.events] == ["last"]


def test_an_interpreter_that_allows_no_thread(stub: Stub, log: Log, monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(_: threading.Thread) -> None:
        raise RuntimeError("can't create new thread at interpreter shutdown")

    with log.client(stub) as client, monkeypatch.context() as patch:
        patch.setattr(threading.Thread, "start", refuse)
        assert client.track({"action": "a"}) is None
    assert [drop.reason for drop in log.drops] == ["shutdown"]


@pytest.mark.skipif(sys.platform == "win32", reason="Windows has no fork")
def test_a_forked_child_starts_empty(stub: Stub) -> None:
    script = """
import os, sys, logbird
client = logbird.Logbird(sys.argv[1], "key", flush_interval=60)
client.track({"action": "parent"})
child = os.fork()
if child == 0:
    client.track({"action": "child"})
    client.close()
    os._exit(0)
assert os.waitpid(child, 0)[1] == 0
client.close()
"""
    subprocess.run([sys.executable, "-W", "ignore", "-c", script, stub.url], check=True, timeout=30)  # noqa: S603
    assert sorted(event["action"] for event in stub.events) == ["child", "parent"]


def test_an_unused_client_is_collected(stub: Stub) -> None:
    before = threading.active_count()
    Logbird(stub.url, "key")
    gc.collect()
    assert threading.active_count() == before
