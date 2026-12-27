"""Attribution, correlation and change lists."""

from typing import Any

import pytest

from logbird import Audit, Carrier, Logbird, LogbirdError, changes_between, request_context

from .conftest import Stub
from .test_client import Log

TRACE = "4bf92f3577b34da6a3ce929d0e0e4736"


@pytest.fixture
def log() -> Log:
    return Log()


def test_every_event_carries_the_request(stub: Stub, log: Log) -> None:
    calls = []

    def actor() -> Any:
        calls.append(1)
        return {"type": "user", "id": 42}

    with log.client(stub, defaults={"tenant": {"id": "from-defaults"}}) as client:
        audit = Audit(client, actor=actor, tenant={"id": "t1"}, context={"operationId": "op_1", "requestId": "req_1"})
        assert not calls
        assert audit.record("invoice.sent")
        audit.record("invoice.viewed", actor={"type": "system"}, tenant=None, context={"parentEventId": "e0"})
    first, second = stub.events
    assert (first["actor"], first["tenant"]) == ({"type": "user", "id": 42}, {"id": "t1"})
    assert second["actor"] == {"type": "system"}
    assert "tenant" not in second
    assert second["context"] == {"operationId": "op_1", "requestId": "req_1", "parentEventId": "e0"}


def test_a_failing_resolver_never_attributes_to_someone_else(stub: Stub, log: Log) -> None:
    def broken() -> Any:
        raise RuntimeError("fictional detail")

    with log.client(stub, defaults={"actor": {"type": "service", "id": "default"}}) as client:
        audit = Audit(client, actor=broken)
        assert audit.record("invoice.sent")
        with pytest.raises(RuntimeError):
            audit.event("invoice.sent")
    [event] = stub.events
    assert "actor" not in event
    assert [error.code for error in log.errors] == ["capture_failed"]


def test_a_job_continues_the_request() -> None:
    client = Logbird(enabled=False)
    request = Audit(
        client,
        actor={"type": "user", "id": "u1"},
        tenant=lambda: {"id": "t1"},
        context={"operationId": "op_1", "traceId": TRACE, "ip": "203.0.113.9"},
    )
    carrier = request.carrier()
    assert carrier == {
        "operationId": "op_1",
        "traceId": TRACE,
        "actor": {"type": "user", "id": "u1"},
        "tenant": {"id": "t1"},
    }
    event = Audit.from_carrier(client, carrier, executor={"type": "worker", "id": "mailer"}).event("invoice.emailed")
    assert event["actor"] == {"type": "user", "id": "u1"}
    assert event["executor"] == {"type": "worker", "id": "mailer"}
    assert event["context"] == {"operationId": "op_1", "traceId": TRACE}


def test_a_job_without_a_request_is_the_system() -> None:
    client = Logbird(enabled=False)
    scheduled = Audit.from_carrier(client, None, executor={"type": "worker"}).event("invoice.expired")
    assert scheduled["actor"] == {"type": "system", "id": "scheduler"}
    # A carrier of an anonymous request does not turn into the system.
    anonymous: Carrier = {"operationId": "op_1"}
    assert Audit.from_carrier(client, anonymous, executor={}).event("a")["actor"] is None


def test_inbound_ids_need_an_opt_in() -> None:
    headers = {"x-logbird-operation": "op_1", "x-request-id": "r" * 257, "user-agent": "F" * 2000}
    closed = request_context(headers)
    assert closed["operationId"] != "op_1"
    assert len(closed["userAgent"]) == 1024
    assert "ip" not in closed
    trusted = request_context(headers, ip="203.0.113.9", use_operation_header=True, use_request_id_header=True)
    assert (trusted["operationId"], trusted["ip"]) == ("op_1", "203.0.113.9")
    assert len(trusted["requestId"]) == 36


@pytest.mark.parametrize(
    ("header", "expected"),
    [
        (f"00-{TRACE}-00f067aa0ba902b7-01", TRACE),
        (f"01-{TRACE}-00f067aa0ba902b7-01-later", TRACE),
        (f"00-{TRACE}-00f067aa0ba902b7-01-extra", None),
        (f"ff-{TRACE}-00f067aa0ba902b7-01", None),
        (f"00-{'0' * 32}-00f067aa0ba902b7-01", None),
        (f"00-{TRACE}-{'0' * 16}-01", None),
        (f"00-{TRACE.upper()}-00f067aa0ba902b7-01", None),
        (f"00-{TRACE}-00f067aa0ba902b7-01\n", None),
    ],
)
def test_trace_ids(header: str, expected: str | None) -> None:
    assert request_context({"traceparent": header}).get("traceId") == expected


def test_changes() -> None:
    before = {"status": "draft", "address": {"city": "Riyadh", "zip": "1"}, "tags": ["a"], "vip": 1, "note": "x"}
    after = {"status": "sent", "address": {"city": "Jeddah", "zip": "1"}, "tags": ["a", "b"], "vip": True, "new": None}
    assert changes_between(before, after) == [
        {"field": "status", "before": "draft", "after": "sent"},
        {"field": "address.city", "before": "Riyadh", "after": "Jeddah"},
        {"field": "tags", "before": ["a"], "after": ["a", "b"]},
        {"field": "vip", "before": 1, "after": True},
        {"field": "note", "before": "x"},
        {"field": "new", "after": None},
    ]
    assert [change["field"] for change in changes_between(before, after, only=["address.city", "vip"])] == [
        "address.city",
        "vip",
    ]
    assert [
        change["field"] for change in changes_between(before, after, only=["address"], ignore=["address.city"])
    ] == []
    assert changes_between(after, after) == []


def test_created_and_deleted_records() -> None:
    row = {"id": 1, "address": {"city": "Riyadh"}, "meta": {}}
    assert changes_between(None, row) == [
        {"field": "id", "after": 1},
        {"field": "address.city", "after": "Riyadh"},
        {"field": "meta", "after": {}},
    ]
    assert changes_between(row, None, only=["id"]) == [{"field": "id", "before": 1}]


def test_changes_state_their_record_only_when_told() -> None:
    [change] = changes_between(
        {"a": 1}, {"a": 2}, record={"type": "invoice", "id": "i1"}, commit={"state": "committed", "id": "tx1"}
    )
    assert change["record"] == {"type": "invoice", "id": "i1"}
    assert change["commit"] == {"state": "committed", "id": "tx1"}


def test_changes_refuse_a_value_without_a_json_form() -> None:
    with pytest.raises(LogbirdError, match="event_invalid"):
        changes_between({"a": 1}, {"a": object()})
