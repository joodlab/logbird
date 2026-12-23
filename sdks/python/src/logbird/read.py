"""Reads stored history on your server."""

import json
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any, Literal, TypeGuard
from urllib.parse import quote, urlencode

from ._http import NO_ANSWER, Endpoint
from .errors import LogbirdError
from .events import instant

EVERYTHING = "timestamp:*"
"""The query for every event a key may read."""
StoredEvent = dict[str, Any]
"""An event as the read API returns it, with camelCase names."""
Mask = Literal["ip", "user_agent", "actor_email"]
Order = Literal["asc", "desc"]

_ANSWER_BYTES = 64 * 1024 * 1024
_REQUEST_SECONDS = 30.0
_PAGE_SIZE = 200
# Logbird stores times in this range and moves a bound outside it to the edge.
_FIRST = datetime(1900, 1, 1, tzinfo=UTC)
_LAST = datetime(2299, 12, 31, 23, 59, 59, 999000, tzinfo=UTC)
_EVENT_FIELDS = {
    "id",
    "timestamp",
    "receivedAt",
    "action",
    "actor",
    "tenant",
    "targets",
    "changes",
    "context",
    "attributes",
}


class _Missing:
    """Tells a selector that was left out from one that is None by mistake."""


_MISSING = _Missing()
Selector = str | int | _Missing


@dataclass(frozen=True, slots=True)
class Page:
    events: list[StoredEvent]
    next_cursor: str | None
    total: int
    total_exact: bool
    """False when `total` is a lower bound."""
    window: tuple[str, str] | None
    """The time range Logbird applied, end excluded. None from a server that does not report it."""


@dataclass(frozen=True, slots=True)
class EventDetail:
    event: StoredEvent
    parents: list[StoredEvent]
    """The nearest events that caused this one, furthest first."""
    child_count: int
    operation_size: int
    payload: dict[str, Any] | None
    """The original event. None when the key or token has a mask."""


@dataclass(frozen=True, slots=True)
class Horizon:
    retention_days: int
    oldest_event_at: str | None


@dataclass(frozen=True, slots=True)
class ViewerToken:
    """A short-lived credential for one scope. It can also export, so give it only to someone who may see all of it."""

    token: str = field(repr=False)
    expires_at: str
    scope: dict[str, Any]

    def as_json(self) -> dict[str, Any]:
        """The answer the browser package `@logbird/embed` expects from your token route."""
        return {"token": self.token, "expiresAt": self.expires_at, "scope": self.scope}


def quote_value(value: str) -> str:
    """A value as an exact, quoted term of the query language."""
    escaped = value.replace("\\", "\\\\").replace('"', '\\"').replace("*", "\\*").replace("\r", "\\r")
    return f'"{escaped}"'


def trail_query(
    *,
    target: tuple[str, str | int] | str | int | _Missing = _MISSING,
    actor: Selector = _MISSING,
    tenant: Selector = _MISSING,
) -> str:
    """The query for one record's, actor's or tenant's events.

    `target` is `(type, id)`, or an id alone. A selector that is given but empty raises, because leaving it out would
    read more than was asked for.
    """
    terms = []
    if isinstance(target, tuple):
        kind, target_id = target
        escaped = str(kind).replace("\\", "\\\\").replace(":", "\\:")
        terms.append(f"record:{quote_value(f'{escaped}:{_required(target_id)}')}")
    elif target is not _MISSING:
        terms.append(f"target:{quote_value(_required(target))}")
    for name, value in (("actor", actor), ("tenant", tenant)):
        if value is not _MISSING:
            terms.append(f"{name}:{quote_value(_required(value))}")
    if not terms:
        raise ValueError("A trail needs a target, an actor or a tenant.")
    return " AND ".join(terms)


def _required(value: object) -> str:
    if isinstance(value, bool) or not isinstance(value, str | int) or not str(value).strip():
        raise ValueError("A selector was given without a value.")
    return str(value)


class Reader:
    """Reads events with a read key, a scoped read key or a viewer token. Every failure raises `LogbirdError`.

    An unreachable Logbird is an error and never an empty history. Keep the key on the server.
    """

    def __init__(self, endpoint: str, read_key: str, *, allow_insecure_http: bool = False) -> None:
        self._url, self._allow_insecure_http = endpoint, allow_insecure_http
        self._endpoint = Endpoint.parse(endpoint, read_key, allow_insecure_http=allow_insecure_http)

    def search(
        self,
        query: str,
        *,
        start: datetime,
        end: datetime | None = None,
        order: Order = "desc",
        limit: int = 50,
        cursor: str | None = None,
    ) -> Page:
        """One page of events from `start` up to `end`, which defaults to now.

        Build `query` with `trail_query`, or pass `EVERYTHING` to read all the key may see.
        """
        window = (instant(start), instant(end) if end else None)
        return self._page(query, window, order=order, limit=limit, cursor=cursor)

    def iterate(
        self, query: str, *, start: datetime, end: datetime | None = None, order: Order = "desc"
    ) -> Iterator[StoredEvent]:
        """Every event of the range, once, page after page.

        A page that does not confirm the range fails the whole read instead of ending it early. Events stored during the
        read may be missing.
        """
        first = (instant(start), instant(end) if end else None)
        window: tuple[str, str | None] = first
        confirmed: tuple[str, str] | None = None
        cursor: str | None = None
        cursors: set[str] = set()
        seen: set[str] = set()
        while True:
            page = self._page(query, window, order=order, limit=_PAGE_SIZE, cursor=cursor)
            if confirmed is None and page.window and _answers(first, page.window):
                window = confirmed = page.window
            # Without a reported range, an explicit end is the only proof of what was read.
            if page.window != confirmed or (confirmed is None and end is None):
                raise LogbirdError("read_window_unverified")
            low, high = window
            if any(not low <= event["timestamp"] or (high and event["timestamp"] >= high) for event in page.events):
                raise LogbirdError("read_invalid_response")
            for event in page.events:
                if event["id"] not in seen:
                    seen.add(event["id"])
                    yield event
            if page.next_cursor is None:
                return
            if not page.next_cursor or page.next_cursor in cursors:
                raise LogbirdError("read_invalid_response")
            cursors.add(page.next_cursor)
            cursor = page.next_cursor

    def get(self, event_id: str) -> EventDetail | None:
        """One event with its causes. None when it does not exist or the key may not see it."""
        if event_id in (".", ".."):
            raise ValueError('The ids "." and ".." have no URL. Search with `id:` instead.')
        answer = self._request(f"/v1/events/{quote(_required(event_id), safe='')}", missing_is_none=True)
        if answer is None:
            return None
        event, parents = answer.get("event"), answer.get("parents")
        child_count, operation_size = answer.get("childCount"), answer.get("operationSize")
        if (
            not _is_event(event)
            or event["id"] != event_id
            or not isinstance(parents, list)
            or not all(map(_is_event, parents))
            or not _is_count(child_count)
            or not _is_count(operation_size)
            or "payload" not in answer
        ):
            raise LogbirdError("read_invalid_response")
        return EventDetail(event, parents, child_count, operation_size, answer["payload"])

    def horizon(self) -> Horizon:
        """How far back the key can read. Use `oldest_event_at` as the start of a whole-history read."""
        answer = self._request("/v1/project") or {}
        days, oldest = answer.get("retentionDays"), answer.get("oldestEventAt")
        if not _is_count(days) or "oldestEventAt" not in answer or not (oldest is None or isinstance(oldest, str)):
            raise LogbirdError("read_invalid_response")
        return Horizon(days, oldest)

    def viewer_token(
        self,
        tenant_id: str | int,
        *,
        target: tuple[str, str | int] | None = None,
        action_prefixes: Sequence[str] = (),
        mask: Sequence[Mask] = (),
        ttl: timedelta = timedelta(minutes=5),
    ) -> ViewerToken:
        """A token that reads one tenant's events, from one minute to one hour. Logbird enforces its scope.

        Authorize the signed-in user first, and take `tenant_id` from their session.
        """
        scope: dict[str, Any] = {"tenantId": _required(tenant_id)}
        if target:
            scope["target"] = {"type": _required(target[0]), "id": _required(target[1])}
        if action_prefixes:
            scope["actionPrefixes"] = list(action_prefixes)
        if mask:
            scope["mask"] = list(mask)
        answer = self._request("/v1/viewer-tokens", {"scope": scope, "ttlSeconds": int(ttl.total_seconds())}) or {}
        token, expires_at = answer.get("token"), answer.get("expiresAt")
        granted = answer.get("scope")
        if not isinstance(token, str) or not token or not isinstance(expires_at, str) or not isinstance(granted, dict):
            raise LogbirdError("read_invalid_response")
        if _comparable(granted) != _comparable(scope):
            raise LogbirdError("read_invalid_response")
        return ViewerToken(token, expires_at, granted)

    def scoped(
        self,
        tenant_id: str | int,
        *,
        target: tuple[str, str | int] | None = None,
        action_prefixes: Sequence[str] = (),
        mask: Sequence[Mask] = (),
    ) -> "Reader":
        """A reader that lasts one minute and sees one tenant, for a history page your server renders.

        Logbird applies the limit, so a mistake in the query cannot show another tenant's events.
        """
        token = self.viewer_token(
            tenant_id, target=target, action_prefixes=action_prefixes, mask=mask, ttl=timedelta(minutes=1)
        )
        return Reader(self._url, token.token, allow_insecure_http=self._allow_insecure_http)

    def _page(
        self, query: str, window: tuple[str, str | None], *, order: Order, limit: int, cursor: str | None
    ) -> Page:
        if not query.strip():
            raise ValueError("The query is empty. Pass EVERYTHING to read all events on purpose.")
        start, end = window
        parameters = {"q": query, "from": start, "to": end, "order": order, "limit": limit, "cursor": cursor}
        given = {name: value for name, value in parameters.items() if value is not None}
        answer = self._request(f"/v1/events?{urlencode(given)}") or {}
        events, next_cursor, applied = answer.get("data"), answer.get("nextCursor"), answer.get("range")
        if (
            not isinstance(events, list)
            or not all(map(_is_event, events))
            or "nextCursor" not in answer
            or not (next_cursor is None or isinstance(next_cursor, str))
            or not _is_count(answer.get("total"))
        ):
            raise LogbirdError("read_invalid_response")
        reported = None
        if applied is not None:
            if not isinstance(applied, dict) or not all(isinstance(applied.get(name), str) for name in ("from", "to")):
                raise LogbirdError("read_invalid_response")
            reported = (applied["from"], applied["to"])
        return Page(events, next_cursor, answer["total"], answer.get("totalExact") is not False, reported)

    def _request(
        self, path: str, body: dict[str, Any] | None = None, *, missing_is_none: bool = False
    ) -> dict[str, Any] | None:
        try:
            answer = self._endpoint.request(
                "GET" if body is None else "POST",
                path,
                body=None if body is None else json.dumps(body).encode(),
                timeout=_REQUEST_SECONDS,
                limit=_ANSWER_BYTES,
            )
        except NO_ANSWER as error:
            raise LogbirdError("read_request_failed") from error
        if missing_is_none and answer.status == 404:
            return None
        if not 200 <= answer.status < 300:
            code = "read_redirect" if 300 <= answer.status < 400 else "read_http_error"
            raise LogbirdError(code, status=answer.status)
        try:
            document = json.loads(answer.body or b"")
        except (ValueError, RecursionError) as error:
            raise LogbirdError("read_invalid_response", status=answer.status) from error
        if not isinstance(document, dict):
            raise LogbirdError("read_invalid_response", status=answer.status)
        return document


def _comparable(scope: dict[str, Any]) -> dict[str, Any]:
    return {name: set(value) if isinstance(value, list) else value for name, value in scope.items()}


def _is_count(value: object) -> TypeGuard[int]:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _is_event(value: object) -> TypeGuard[StoredEvent]:
    return (
        isinstance(value, dict)
        and value.keys() >= _EVENT_FIELDS
        and all(isinstance(value[name], str) for name in ("id", "timestamp", "action"))
    )


def _answers(asked: tuple[str, str | None], applied: tuple[str, str]) -> bool:
    def clamp(bound: str) -> datetime:
        return min(_LAST, max(_FIRST, datetime.fromisoformat(bound)))

    try:
        low, high = map(datetime.fromisoformat, applied)
        return low < high and low == clamp(asked[0]) and (asked[1] is None or high == clamp(asked[1]))
    except (ValueError, TypeError):
        return False
