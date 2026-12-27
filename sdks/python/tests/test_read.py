"""Reads fail loudly: no answer, or an answer about something else, is never an empty history."""

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest

from logbird import EVERYTHING, LogbirdError, Reader, trail_query

from .conftest import Answer, Request, Stub

GOLDEN = Path(__file__).parents[2] / "dotnet/tests/Logbird.Tests/Fixtures/trail-query.golden.txt"
START, END = datetime(2026, 1, 1, tzinfo=UTC), datetime(2026, 2, 1, tzinfo=UTC)
WINDOW = {"from": "2026-01-01T00:00:00.000Z", "to": "2026-02-01T00:00:00.000Z"}


def stored(event_id: str, timestamp: str = "2026-01-05T00:00:00.000Z") -> dict[str, Any]:
    parts: dict[str, Any] = {
        "actor": None,
        "tenant": None,
        "targets": [],
        "changes": [],
        "context": {},
        "attributes": {},
    }
    return {"id": event_id, "timestamp": timestamp, "receivedAt": timestamp, "action": "a", **parts}


def page(ids: str, cursor: str | None = None, **more: Any) -> Answer:
    body = {"data": list(map(stored, ids)), "nextCursor": cursor, "total": len(ids), "tookMs": 1, "range": WINDOW}
    return Answer(200, {**body, **more})


def reader(stub: Stub, *answers: Answer) -> Reader:
    remaining = list(answers)
    stub.handler = lambda _: remaining.pop(0)
    return Reader(stub.url, "lb_read_fictional")


def query_of(request: Request) -> dict[str, str]:
    return {name: values[0] for name, values in parse_qs(urlsplit(request.path).query).items()}


@pytest.mark.parametrize("line", GOLDEN.read_text(encoding="utf-8").rstrip("\n").split("\n"))
def test_the_same_query_as_the_other_sdks(line: str) -> None:
    case = json.loads(line)
    given = dict(case["input"])
    extra = given.pop("q", "").strip()
    if target := given.get("target"):
        given["target"] = (target["type"], target["id"]) if "type" in target else target["id"]
    given = {name: given[name] for name in ("target", "actor", "tenant") if name in given}
    if extra:
        # Python does not join free text to a trail, so only the rest of the query is compared.
        assert case["q"] == " AND ".join([f"({extra})", *([trail_query(**given)] if given else [])])
    else:
        assert trail_query(**given) == case["q"]


@pytest.mark.parametrize(
    "selectors",
    [
        {},
        {"tenant": None},
        {"tenant": ""},
        {"actor": " ", "tenant": "t"},
        {"target": ("invoice", None)},
        {"target": None},
    ],
)
def test_a_missing_value_never_widens_a_trail(selectors: Any) -> None:
    with pytest.raises(ValueError, match=r"without a value|needs a target"):
        trail_query(**selectors)


def test_one_page(stub: Stub) -> None:
    result = reader(stub, page("ab", "c1", totalExact=False)).search(EVERYTHING, start=START, end=END, limit=2)
    assert [event["id"] for event in result.events] == ["a", "b"]
    assert (result.next_cursor, result.total, result.total_exact) == ("c1", 2, False)
    [request] = stub.requests
    assert request.headers["authorization"] == "Bearer lb_read_fictional"
    assert query_of(request) == {"q": EVERYTHING, **WINDOW, "order": "desc", "limit": "2"}


def test_a_start_needs_a_time_zone(stub: Stub) -> None:
    with pytest.raises(ValueError, match="time zone"):
        reader(stub).search(EVERYTHING, start=datetime(2026, 1, 1))
    with pytest.raises(ValueError, match="empty"):
        reader(stub).search(" ", start=START)
    assert not stub.requests


def test_a_whole_trail_keeps_the_first_range(stub: Stub) -> None:
    history = reader(stub, page("ab", "c1"), page("bc", "c2"), page("")).iterate(EVERYTHING, start=START)
    assert [event["id"] for event in history] == ["a", "b", "c"]
    first, second, third = map(query_of, stub.requests)
    assert "to" not in first
    assert (second["to"], second["cursor"], third["cursor"]) == (WINDOW["to"], "c1", "c2")


@pytest.mark.parametrize(
    ("answers", "code"),
    [
        ([page("a", range={**WINDOW, "from": "2026-01-02T00:00:00.000Z"})], "read_window_unverified"),
        ([page("a", range=None)], "read_window_unverified"),
        ([page("a", "c1"), page("b", range={**WINDOW, "to": "2026-01-20T00:00:00.000Z"})], "read_window_unverified"),
        ([page("a", "c1"), page("b", range=None)], "read_window_unverified"),
        ([page("a", "c1"), page("b", "c1")], "read_invalid_response"),
        ([page("a", "")], "read_invalid_response"),
        ([page("", data=[stored("a", "2025-01-01T00:00:00.000Z")])], "read_invalid_response"),
        ([page("a", "c1"), Answer(503)], "read_http_error"),
    ],
)
def test_a_doubtful_page_fails_the_whole_read(stub: Stub, answers: list[Answer], code: str) -> None:
    with pytest.raises(LogbirdError) as failure:
        list(reader(stub, *answers).iterate(EVERYTHING, start=START))
    assert failure.value.code == code


@pytest.mark.parametrize(
    ("answer", "code"),
    [
        (Answer(401), "read_http_error"),
        (Answer(302, headers={"Location": "/"}), "read_redirect"),
        (Answer(200, b"<html>"), "read_invalid_response"),
        (Answer(200, []), "read_invalid_response"),
        (Answer(200, {"data": [{}], "nextCursor": None, "total": 1}), "read_invalid_response"),
        (Answer(200, {"error": {}}), "read_invalid_response"),
    ],
)
def test_a_failed_read(stub: Stub, answer: Answer, code: str) -> None:
    with pytest.raises(LogbirdError) as failure:
        reader(stub, answer).search(EVERYTHING, start=START)
    assert failure.value.code == code


def test_no_answer_is_an_error() -> None:
    with pytest.raises(LogbirdError, match="read_request_failed"):
        Reader("http://127.0.0.1:9", "key").horizon()


def test_one_event(stub: Stub) -> None:
    detail = {
        "event": stored("a/b"),
        "parents": [stored("p")],
        "childCount": 1,
        "operationSize": 3,
        "payload": {"x": 1},
    }
    client = reader(stub, Answer(200, detail), Answer(404), Answer(200, detail))
    found = client.get("a/b")
    assert found
    assert (found.event["id"], found.child_count, found.payload) == ("a/b", 1, {"x": 1})
    assert stub.requests[0].path == "/v1/events/a%2Fb"
    assert client.get("unknown") is None
    with pytest.raises(LogbirdError, match="read_invalid_response"):
        client.get("another")
    with pytest.raises(ValueError, match="no URL"):
        client.get("..")


def test_a_scoped_reader_never_uses_the_read_key(stub: Stub) -> None:
    def answer(request: Request) -> Answer:
        if request.path == "/v1/viewer-tokens":
            return Answer(201, {"token": "lbv1.fictional", "expiresAt": "later", "scope": request.body["scope"]})
        return page("a")

    stub.handler = answer
    client = Reader(stub.url, "lb_read_fictional")
    client.scoped("t1", target=("invoice", 7), mask=["ip"]).search(EVERYTHING, start=START)
    mint, read = stub.requests
    assert mint.body == {
        "scope": {"tenantId": "t1", "target": {"type": "invoice", "id": "7"}, "mask": ["ip"]},
        "ttlSeconds": 60,
    }
    assert read.headers["authorization"] == "Bearer lbv1.fictional"
    token = client.viewer_token("t1", ttl=timedelta(minutes=2))
    assert "lbv1" not in repr(token)
    assert token.as_json() == {"token": "lbv1.fictional", "expiresAt": "later", "scope": {"tenantId": "t1"}}
    with pytest.raises(ValueError, match="without a value"):
        client.scoped("")


def test_a_token_for_another_scope_is_refused(stub: Stub) -> None:
    for scope in ({"tenantId": "t2", "mask": ["ip"]}, {"tenantId": "t1"}):
        answer = Answer(201, {"token": "t", "expiresAt": "later", "scope": scope})
        with pytest.raises(LogbirdError, match="read_invalid_response"):
            reader(stub, answer).viewer_token("t1", mask=["ip"])


def test_the_horizon(stub: Stub) -> None:
    horizon = reader(stub, Answer(200, {"retentionDays": 90, "oldestEventAt": None})).horizon()
    assert (horizon.retention_days, horizon.oldest_event_at) == (90, None)
