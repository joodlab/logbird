"""Who is acting, for whom and in which request, so that no call site repeats it."""

import re
from collections.abc import Callable, Mapping
from typing import Any, NotRequired, Self, TypeAlias, TypedDict, TypeVar, Unpack, cast

from .client import Logbird
from .errors import LogbirdError
from .events import Actor, Context, Event, EventFields, Executor, Impersonator, Tenant, uuid7

T = TypeVar("T")
Source: TypeAlias = T | Callable[[], T | None] | None
"""A value, or a function that is called for each event."""

_TRACEPARENT = re.compile(r"([\da-f]{2})-([\da-f]{32})-([\da-f]{16})-[\da-f]{2}(-.*)?", re.ASCII)
_MAX_HEADER_ID = 256
_MAX_USER_AGENT = 1024


class Carrier(TypedDict):
    """What a job needs to continue a request's trail. Plain JSON, with the names the TypeScript SDK uses."""

    operationId: str
    requestId: NotRequired[str]
    traceId: NotRequired[str]
    parentEventId: NotRequired[str]
    actor: NotRequired[Actor]
    impersonator: NotRequired[Impersonator]
    tenant: NotRequired[Tenant]


class Audit:
    """Adds the actor, tenant and correlation ids to every event of one request or job.

    Take the actor and tenant from what your server authenticated, never from the request body. A field given on the
    event wins over the one here, and `None` leaves the field out, a client default included.
    """

    def __init__(
        self,
        client: Logbird,
        *,
        actor: Source[Actor] = None,
        tenant: Source[Tenant] = None,
        impersonator: Source[Impersonator] = None,
        executor: Source[Executor] = None,
        context: Context | None = None,
    ) -> None:
        self._client = client
        self._parties: dict[str, Source[Any]] = {
            "actor": actor,
            "tenant": tenant,
            "impersonator": impersonator,
            "executor": executor,
        }
        self.context: Context = {"operationId": uuid7(), **(context or {})}

    def event(self, action: str, **fields: Unpack[EventFields]) -> Event:
        """The complete event, for an outbox. An error from an actor or tenant function is raised."""
        return self._event(action, fields, lambda source: source() if callable(source) else source)

    def record(self, action: str, **fields: Unpack[EventFields]) -> str | None:
        """Queues the event and returns its id. Never raises.

        When an actor or tenant function fails, the event is recorded without that field and `on_error` gets
        `capture_failed`.
        """

        def resolve(source: Source[Any]) -> Any:
            try:
                return source() if callable(source) else source
            except Exception:
                self._client._report(LogbirdError("capture_failed"))
                return None

        return self._client.track(self._event(action, fields, resolve))

    def _event(self, action: str, fields: EventFields, resolve: Callable[[Source[Any]], Any]) -> Event:
        event: dict[str, Any] = {"action": action, **fields}
        for name, source in self._parties.items():
            if name not in event:
                event[name] = resolve(source)
        event["context"] = {**self.context, **(fields.get("context") or {})}
        return cast(Event, event)

    def carrier(self) -> Carrier:
        """What to put into a job's payload. Raises when the actor or tenant cannot be read."""
        parties = self.event("carrier")
        carried: dict[str, Any] = {
            name: self.context[name]
            for name in ("operationId", "requestId", "traceId", "parentEventId")
            if name in self.context
        }
        for name in ("actor", "impersonator", "tenant"):
            if value := parties.get(name):
                carried[name] = value
        return cast(Carrier, carried)

    @classmethod
    def from_carrier(cls, client: Logbird, carrier: Carrier | None, *, executor: Executor) -> Self:
        """Continues a request inside a job. Without a carrier the actor is the system."""
        carried: Mapping[str, Any] = carrier or {"actor": {"type": "system", "id": "scheduler"}}
        context = {
            name: carried[name]
            for name in ("operationId", "requestId", "traceId", "parentEventId")
            if carried.get(name)
        }
        return cls(
            client,
            actor=carried.get("actor"),
            tenant=carried.get("tenant"),
            impersonator=carried.get("impersonator"),
            executor=executor,
            context=cast(Context, context),
        )


def request_context(
    headers: Mapping[str, str],
    *,
    ip: str | None = None,
    use_operation_header: bool = False,
    use_request_id_header: bool = False,
) -> Context:
    """The correlation fields of one HTTP request. `headers` must ignore letter case, as Django's and Starlette's do.

    Any caller can send `x-logbird-operation` and `x-request-id`. Use them only behind a proxy that sets or removes
    them. The same goes for the address: pass the one your own proxy setup vouches for.
    """

    def inbound(name: str, enabled: bool) -> str:
        # An id that is too long is ignored, because cutting it could make two ids equal.
        value = headers.get(name) if enabled else None
        return value if value and len(value) <= _MAX_HEADER_ID else uuid7()

    context: Context = {
        "operationId": inbound("x-logbird-operation", use_operation_header),
        "requestId": inbound("x-request-id", use_request_id_header),
    }
    if trace_id := _trace_id(headers.get("traceparent")):
        context["traceId"] = trace_id
    if user_agent := headers.get("user-agent"):
        context["userAgent"] = user_agent[:_MAX_USER_AGENT]
    if ip:
        context["ip"] = ip
    return context


def _trace_id(header: str | None) -> str | None:
    """The trace id of a valid W3C `traceparent`. Later versions may add fields after the flags."""
    match = _TRACEPARENT.fullmatch(header or "")
    if (
        not match
        or match[1] == "ff"
        or (match[1] == "00" and match[4])
        or not match[2].strip("0")
        or not match[3].strip("0")
    ):
        return None
    return match[2]
