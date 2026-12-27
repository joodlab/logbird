"""Event types and the step that turns an event into the exact JSON text that is sent."""

import json
import math
import secrets
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from datetime import time as clock_time
from decimal import Decimal
from enum import Enum
from typing import Any, Literal, NotRequired, TypedDict
from uuid import UUID

from .errors import LogbirdError
from .redaction import Redaction, Redactor, utf16_length

MAX_EVENT_BYTES = 256 * 1024
MAX_DEPTH = 100
MAX_ID_UNITS = 256


class Actor(TypedDict, total=False):
    type: str
    id: str | int
    name: str
    email: str


class Impersonator(TypedDict, total=False):
    id: str | int
    name: str


class Executor(TypedDict, total=False):
    type: str
    id: str | int
    name: str
    jobId: str | int
    attempt: int


class Tenant(TypedDict):
    id: str | int
    name: NotRequired[str]


class Target(TypedDict):
    type: str
    id: str | int
    name: NotRequired[str]


class ChangeRecord(TypedDict):
    """The record a change belongs to, for events that change several. List it in `targets` too."""

    type: str
    id: str | int
    version: NotRequired[str | int]


class ChangeCommit(TypedDict):
    """What you checked about the write behind a change. Leave it out when nothing was checked."""

    state: Literal["committed", "rolled_back", "unknown"]
    id: NotRequired[str | int]


class Change(TypedDict):
    """Leave `before` out for a created field and `after` out for a removed one. `None` is an explicit null."""

    field: str
    before: NotRequired[object]
    after: NotRequired[object]
    record: NotRequired[ChangeRecord]
    commit: NotRequired[ChangeCommit]


class Context(TypedDict, total=False):
    operationId: str
    parentEventId: str
    requestId: str
    traceId: str
    ip: str
    userAgent: str
    client: dict[str, object]
    geo: dict[str, object]


class EventFields(TypedDict, total=False):
    id: str
    occurredAt: str | datetime
    environment: str
    outcome: str
    severity: str
    description: str
    actor: Actor | None
    impersonator: Impersonator | None
    executor: Executor | None
    tenant: Tenant | None
    source: str
    targets: list[Target]
    changes: list[Change]
    context: Context
    metadata: dict[str, Any]
    schemaVersion: str


class Event(EventFields):
    """The recommended fields, with the names Logbird uses on the wire. Any other key is accepted too."""

    action: str


def uuid7() -> str:
    """A time-ordered id for an event."""
    value = (time.time_ns() // 1_000_000) << 80 | secrets.randbits(80)
    value = value & ~(0xF << 76) | 0x7 << 76
    return str(UUID(int=value & ~(0x3 << 62) | 0x2 << 62))


def plain(value: object, depth: int = 0) -> Any:
    """An owned copy that holds only JSON types. Refuses anything whose JSON form would be a guess."""
    if depth > MAX_DEPTH:
        raise LogbirdError("input_too_deep")
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, Enum):
        return plain(value.value, depth)
    if isinstance(value, str):
        return str(value)
    if isinstance(value, int):
        return int(value)
    if isinstance(value, float):
        return float(value) if math.isfinite(value) else None
    if isinstance(value, Decimal | UUID):
        return str(value)
    if isinstance(value, date | clock_time):
        return value.isoformat()
    if isinstance(value, Mapping):
        copy = {}
        for key, item in value.items():
            if not isinstance(key, str | int) or isinstance(key, bool):
                raise LogbirdError("event_invalid")
            copy[str(key.value if isinstance(key, Enum) else key)] = plain(item, depth + 1)
        return copy
    if isinstance(value, list | tuple):
        return [plain(item, depth + 1) for item in value]
    raise LogbirdError("event_invalid")


def to_json(value: object) -> str:
    text = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    try:
        text.encode()
    except UnicodeEncodeError:
        # A lone surrogate has no UTF-8 form. Escaped, it reaches Logbird unchanged.
        return json.dumps(value, allow_nan=False, separators=(",", ":"))
    return text


def instant(value: datetime) -> str:
    """ISO 8601 in UTC with milliseconds. A time without a zone is refused, because it could mean several instants."""
    if value.utcoffset() is None:
        raise ValueError("The time needs a time zone, for example datetime.now(UTC).")
    return value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


@dataclass(frozen=True, slots=True)
class PreparedEvent:
    """An event as every attempt sends it. `body` is its JSON text. Store and resend it unchanged."""

    id: str
    body: str = field(repr=False)


BeforeSend = Callable[[dict[str, Any]], Mapping[str, object] | None]


def apply_hook(before_send: BeforeSend, event: dict[str, Any]) -> dict[str, Any] | None:
    """What the hook returns is what is sent. None drops the event."""
    try:
        result = before_send(event)
    except Exception as error:
        raise LogbirdError("before_send_failed") from error
    return None if result is None else {key: value for key, value in _fields(result).items() if value is not None}


class Preparer:
    """Fixes an event's id, time and redacted JSON once, and raises `LogbirdError` for one Logbird would refuse."""

    def __init__(self, defaults: Mapping[str, object] | None = None, redaction: Redaction | None = None) -> None:
        self._defaults = plain(defaults or {})
        self._redact = Redactor(redaction or Redaction())

    def __call__(self, event: Mapping[str, object]) -> PreparedEvent:
        return self.finish(self.fill(event))

    def fill(self, event: Mapping[str, object]) -> dict[str, Any]:
        """The event over the defaults. An id and a time are added when they are missing."""
        own = _fields(event)
        # A copy, because a hook may change what it receives.
        defaults = plain(self._defaults)
        # None leaves a field out, a default included.
        prepared = {key: value for key, value in {**defaults, **own}.items() if value is not None}
        for name in ("context", "metadata"):
            base, given = defaults.get(name) or {}, own.get(name)
            if given is None or isinstance(given, dict):
                prepared[name] = {**base, **(given or {})}
        prepared.setdefault("id", uuid7())
        prepared.setdefault("occurredAt", instant(datetime.now(UTC)))
        return prepared

    def finish(self, prepared: dict[str, Any]) -> PreparedEvent:
        """Checks, redacts and serializes. Only a missing id is still added, for an event that a hook replaced."""
        event_id, action = prepared.get("id") or uuid7(), prepared.get("action")
        if not isinstance(action, str) or not action.strip():
            raise LogbirdError("event_invalid")
        if not isinstance(event_id, str) or not is_event_id(event_id.strip()):
            raise LogbirdError("event_invalid")
        prepared = {**prepared, "id": event_id.strip()}
        body = to_json(self._redact(prepared))
        if len(body.encode()) > MAX_EVENT_BYTES:
            raise LogbirdError("event_too_large")
        return PreparedEvent(prepared["id"], body)


def _fields(event: Mapping[str, object]) -> dict[str, Any]:
    if not isinstance(event, Mapping):
        raise LogbirdError("event_invalid")
    occurred_at = event.get("occurredAt")
    try:
        if isinstance(occurred_at, datetime):
            event = {**event, "occurredAt": instant(occurred_at)}
        return dict(plain(event))
    except (ValueError, OverflowError, RecursionError) as error:
        raise LogbirdError("event_invalid") from error


def is_event_id(value: str) -> bool:
    return (
        bool(value)
        and utf16_length(value) <= MAX_ID_UNITS
        and not any(char == "\0" or "\ud800" <= char <= "\udfff" for char in value)
    )
