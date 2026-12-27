"""What one answer settles. An event counts as delivered only when the answer says so."""

from typing import Any

import pytest

from logbird._http import Endpoint
from logbird.delivery import Attempt, Delivered, IngestWarning, Rejected, Unsettled, deliver
from logbird.errors import LogbirdError
from logbird.events import PreparedEvent

from .conftest import Answer, Request, Stub, receipt


def send(stub: Stub, answer: Answer, ids: str = "abc") -> Attempt:
    stub.handler = lambda _: answer
    events = [PreparedEvent(event_id, f'{{"id":"{event_id}"}}') for event_id in ids]
    return deliver(Endpoint.parse(stub.url, "lb_ingest_fictional"), events, timeout=5)


def refusal(index: int, code: str) -> dict[str, Any]:
    return {"index": index, "reason": "Fictional", "code": code}


def pending(ids: list[str], indices: list[int], event_ids: list[str], **more: Any) -> Answer:
    details = {"accepted": len(ids), "ids": ids, "rejected": [], "indices": indices, "eventIds": event_ids, **more}
    return Answer(503, {"error": {"code": "ingest_pending", "message": "Fictional", "details": details}})


def test_the_request(stub: Stub) -> None:
    assert send(stub, receipt(["a", "b", "c"])) == Attempt((Delivered(),) * 3, None)
    [request] = stub.requests
    assert (request.method, request.path) == ("POST", "/v1/events")
    assert request.headers["authorization"] == "Bearer lb_ingest_fictional"
    assert request.headers["x-logbird-sdk"].startswith("python/")
    assert request.headers["logbird-retry"] == "subset"
    assert request.body == {"events": [{"id": "a"}, {"id": "b"}, {"id": "c"}]}


def test_each_event_gets_its_own_outcome(stub: Stub) -> None:
    warning = {"index": 0, "code": "changes_truncated", "message": "Fictional"}
    answer = receipt(
        ["a"], [refusal(1, "invalid_event"), refusal(2, "unverified_after_parse_failure")], warnings=[warning]
    )
    attempt = send(stub, answer)
    # The server never looked at the third event, so it must be sent again.
    assert attempt.outcomes == (
        Delivered((IngestWarning("a", "changes_truncated"),)),
        Rejected("invalid_event"),
        Unsettled(),
    )
    assert attempt.failure
    assert attempt.failure.code == "ingest_unacknowledged"


def test_a_503_settles_what_it_names(stub: Stub) -> None:
    answer = pending(["a"], [2], ["c"], rejected=[refusal(1, "a_later_code")])
    answer.headers["Retry-After"] = "7"
    attempt = send(stub, answer)
    assert attempt.outcomes == (Delivered(), Rejected(None), Unsettled())
    assert attempt.failure
    assert (attempt.failure.status, attempt.failure.server_code) == (503, "ingest_pending")
    assert attempt.retry_after == 7


@pytest.mark.parametrize(
    "answer",
    [
        pytest.param(Answer(202, b""), id="empty"),
        pytest.param(Answer(202, b"<html>"), id="not JSON"),
        pytest.param(Answer(200, {"ok": True}), id="another service"),
        pytest.param(Answer(202, {"accepted": 3, "ids": ["a", "b"], "rejected": []}), id="wrong count"),
        pytest.param(receipt(["a", "b", "c", "d"]), id="unknown id"),
        pytest.param(receipt(["a", "b", "c", "c"]), id="id twice"),
        pytest.param(receipt(["a", "b"], [refusal(9, "invalid_event")]), id="index out of range"),
        pytest.param(receipt(["a", "b"], [refusal(True, "invalid_event")]), id="index is a boolean"),
        pytest.param(pending(["a"], [1], ["b"]), id="503 that forgets an event"),
        pytest.param(pending(["a"], [1, 2], ["c", "b"]), id="503 whose ids and positions differ"),
        pytest.param(pending(["a", "b"], [1, 2], ["b", "c"]), id="503 that both stores and retries an event"),
        pytest.param(Answer(503, {"error": {"code": "ingest_pending"}}), id="503 without details"),
        pytest.param(Answer(503, b"upstream unavailable"), id="503 from a proxy"),
        pytest.param(Answer(500), id="500"),
        pytest.param(Answer(202, b"{", {"Content-Length": "90"}), id="cut off"),
    ],
)
def test_an_answer_that_does_not_add_up_settles_nothing(stub: Stub, answer: Answer) -> None:
    attempt = send(stub, answer)
    assert attempt.outcomes == (Unsettled(),) * 3
    assert attempt.failure
    assert attempt.failure.status == answer.status


def test_a_duplicate_id_accepted_once_is_ambiguous(stub: Stub) -> None:
    assert send(stub, receipt(["a", "b"]), "aab").outcomes == (Unsettled(), Unsettled(), Delivered())
    refused = receipt(["a", "b"], [refusal(1, "duplicate_id_conflict")])
    assert send(stub, refused, "aab").outcomes == (Delivered(), Rejected("duplicate_id_conflict"), Delivered())


def test_the_key_never_follows_a_redirect(stub: Stub) -> None:
    attempt = send(stub, Answer(307, headers={"Location": f"{stub.url}/elsewhere"}))
    assert attempt.failure
    assert attempt.failure.code == "ingest_redirect"
    assert len(stub.requests) == 1


def test_no_answer(stub: Stub) -> None:
    def hang_up(request: Request) -> Answer:
        raise ConnectionAbortedError

    event = PreparedEvent("a", "{}")
    closed = Endpoint.parse("http://127.0.0.1:9", "key")
    attempt = deliver(closed, [event], timeout=0.5)
    assert attempt.outcomes == (Unsettled(),)
    assert attempt.failure
    assert (attempt.failure.code, attempt.failure.status) == ("ingest_request_failed", None)


@pytest.mark.parametrize(
    ("url", "key"),
    [
        ("http://audit.example.invalid", "key"),
        ("https://user:pw@audit.example.invalid", "key"),
        ("https://audit.example.invalid?x=1", "key"),
        ("ftp://127.0.0.1", "key"),
        ("audit.example.invalid", "key"),
        ("https://audit.example.invalid", ""),
        ("https://audit.example.invalid", "key\r\nX-Other: 1"),
        ("https://audit.example.invalid:99999", "key"),
        ("", "key"),
    ],
)
def test_refused_endpoints(url: str, key: str) -> None:
    with pytest.raises(LogbirdError, match="options_invalid"):
        Endpoint.parse(url, key)


def test_accepted_endpoints() -> None:
    for url in ("https://audit.example.invalid/logbird/", "http://localhost:4601", "http://[::1]:4601"):
        assert "secret" not in repr(Endpoint.parse(url, "secret"))
    assert Endpoint.parse("http://logbird.internal", "key", allow_insecure_http=True).host == "logbird.internal"
