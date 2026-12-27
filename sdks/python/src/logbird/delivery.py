"""One delivery attempt, and what Logbird's answer settled for each event.

`deliver` neither queues nor retries. The client and the outbox build on it.
"""

import json
import math
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from ._http import NO_ANSWER, Endpoint
from .errors import LogbirdError
from .events import PreparedEvent

MAX_REQUEST_BYTES = 5 * 1024 * 1024
MAX_REQUEST_EVENTS = 1000
_ENVELOPE = ('{"events":[', "]}")
ENVELOPE_BYTES = sum(map(len, _ENVELOPE))
_ANSWER_BYTES = 4 * 1024 * 1024
_REJECTION_CODES = {
    "invalid_event",
    "invalid_event_id",
    "duplicate_id_conflict",
    "stored_event_unreadable",
    "unverified_after_parse_failure",
}


@dataclass(frozen=True, slots=True)
class IngestWarning:
    """The event is stored, and something about it was adjusted. `code` is None for an adjusted id or time."""

    event_id: str
    code: str | None


@dataclass(frozen=True, slots=True)
class Delivered:
    warnings: tuple[IngestWarning, ...] = ()


@dataclass(frozen=True, slots=True)
class Rejected:
    """Logbird refused this event for its content. Sending it again gives the same answer.

    `code` is None for a code this SDK does not know.
    """

    code: str | None


@dataclass(frozen=True, slots=True)
class Unsettled:
    """Not answered for. The event may already be stored. Sending the same id and body again never duplicates it."""


Outcome = Delivered | Rejected | Unsettled


@dataclass(frozen=True, slots=True)
class Attempt:
    outcomes: tuple[Outcome, ...]
    """One per event, in the order they were sent."""
    failure: LogbirdError | None
    """Why at least one event is unsettled."""
    retry_after: float | None = None
    """The seconds the server asked to wait."""


def deliver(endpoint: Endpoint, events: Sequence[PreparedEvent], *, timeout: float) -> Attempt:
    """Sends the events in one request, once. A delivery failure is returned, never raised."""
    body = ",".join(event.body for event in events).join(_ENVELOPE).encode()
    nothing: tuple[Outcome, ...] = (Unsettled(),) * len(events)
    try:
        answer = endpoint.request(
            "POST",
            "/v1/events",
            body=body,
            # The server may then settle part of a batch and name the rest.
            headers={"Logbird-Retry": "subset"},
            timeout=timeout,
            limit=_ANSWER_BYTES,
        )
    except NO_ANSWER:
        return Attempt(nothing, LogbirdError("ingest_request_failed"))
    status, retry_after = answer.status, _seconds(answer.headers.get("Retry-After"))
    if status != 503 and not 200 <= status < 300:
        code = "ingest_redirect" if 300 <= status < 400 else "ingest_http_error"
        return Attempt(nothing, LogbirdError(code, status=status), retry_after)
    try:
        document = json.loads(answer.body or b"")
    except (ValueError, RecursionError):
        document = None
    outcomes, server_code = _settle(document, [event.id for event in events], partial=status == 503)
    failure = None
    if any(isinstance(outcome, Unsettled) for outcome in outcomes):
        code = "ingest_http_error" if status == 503 else "ingest_unacknowledged"
        failure = LogbirdError(code, status=status, server_code=server_code)
    return Attempt(outcomes, failure, retry_after)


def _seconds(header: str | None) -> float | None:
    try:
        seconds = float(header or "")
    except ValueError:
        return None
    return seconds if math.isfinite(seconds) and seconds >= 0 else None


def _object(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _is_index(value: Any, size: int) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value < size


def _settle(document: Any, ids: list[str], *, partial: bool) -> tuple[tuple[Outcome, ...], str | None]:
    """Reads a receipt. An event is settled only when the answer names it and the answer adds up."""
    server_code = None
    if partial:
        error = _object(_object(document).get("error"))
        server_code = error.get("code")
        if server_code not in ("ingest_pending", "ingest_unavailable"):
            return (Unsettled(),) * len(ids), None
        document = error.get("details")
    receipt = _object(document)
    rejected, complete = _rejections(receipt.get("rejected"), len(ids))
    delivered = _deliveries(receipt, ids, rejected, partial=partial) if complete else None
    warnings = receipt.get("warnings") if delivered else None
    outcomes: list[Outcome] = []
    for index, event_id in enumerate(ids):
        # The server stopped checking before it reached an unverified event, so that says nothing about it.
        if index in rejected and rejected[index] != "unverified_after_parse_failure":
            outcomes.append(Rejected(rejected[index]))
        elif delivered and index in delivered:
            outcomes.append(Delivered(_warnings(warnings, index, event_id)))
        else:
            outcomes.append(Unsettled())
    return tuple(outcomes), server_code


def _rejections(entries: Any, size: int) -> tuple[dict[int, str | None], bool]:
    rejected: dict[int, str | None] = {}
    if not isinstance(entries, list):
        return rejected, False
    for entry in map(_object, entries):
        index, code = entry.get("index", -1), entry.get("code")
        if _is_index(index, size) and index not in rejected and isinstance(entry.get("reason"), str):
            rejected[index] = code if code in _REJECTION_CODES else None
    return rejected, len(rejected) == len(entries)


def _deliveries(
    receipt: dict[str, Any], ids: list[str], rejected: dict[int, str | None], *, partial: bool
) -> set[int] | None:
    accepted = receipt.get("ids")
    if (
        not isinstance(accepted, list)
        or len(accepted) != receipt.get("accepted")
        or not all(isinstance(item, str) for item in accepted)
    ):
        return None
    open_positions = [index for index in range(len(ids)) if index not in rejected]
    if partial:
        # A 503 must say which positions remain. Without them its list of ids is ambiguous.
        indices, event_ids = receipt.get("indices"), receipt.get("eventIds")
        if (
            not isinstance(indices, list)
            or not isinstance(event_ids, list)
            or len(set(map(str, indices))) != len(indices)
        ):
            return None
        if not all(_is_index(index, len(ids)) and index not in rejected for index in indices):
            return None
        if [ids[index] for index in indices] != event_ids:
            return None
        open_positions = [index for index in open_positions if index not in indices]
        if Counter(ids[index] for index in open_positions) != Counter(accepted):
            return None
        return set(open_positions)
    sent, credit = Counter(ids[index] for index in open_positions), Counter(accepted)
    if any(count > sent[event_id] for event_id, count in credit.items()):
        return None
    # An id sent twice and accepted once does not say which of the two was stored.
    return {index for index in open_positions if credit[ids[index]] == sent[ids[index]]}


def _warnings(entries: Any, index: int, event_id: str) -> tuple[IngestWarning, ...]:
    return tuple(
        IngestWarning(event_id, code if isinstance(code := entry.get("code"), str) else None)
        for entry in map(_object, entries if isinstance(entries, list) else ())
        if entry.get("index") == index
    )
