"""Logbird for Django: an `Audit` per request, and an outbox in your transaction."""

from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager, suppress
from functools import cache
from typing import Any, cast

from django.conf import settings
from django.core.exceptions import ImproperlyConfigured
from django.core.signals import setting_changed
from django.db import DEFAULT_DB_ALIAS, connections, transaction
from django.db.models import Model
from django.http import HttpRequest
from django.utils.module_loading import import_string

from ..client import Logbird
from ..context import Audit, request_context
from ..errors import LogbirdError
from ..events import Actor
from ..outbox import Execute, Outbox

__all__ = ["DjangoOutbox", "audit", "field_values", "get_client", "get_outbox"]

_CLIENT_OPTIONS = {"ENABLED", "DEFAULTS", "REDACTION", "ALLOW_INSECURE_HTTP"}
_CALLBACKS = {"ON_ERROR", "ON_DROP", "ON_WARNING", "BEFORE_SEND"}
_RESOLVERS = {"ACTOR", "TENANT", "IMPERSONATOR", "IP"}
_HEADERS = {"USE_OPERATION_HEADER", "USE_REQUEST_ID_HEADER"}
_KNOWN = {"ENDPOINT", "INGEST_KEY"} | _CLIENT_OPTIONS | _CALLBACKS | _RESOLVERS | _HEADERS


@cache
def _config() -> dict[str, Any]:
    config = getattr(settings, "LOGBIRD", None)
    if not isinstance(config, dict):
        raise ImproperlyConfigured("Set LOGBIRD in your settings.")
    if unknown := sorted(config.keys() - _KNOWN):
        raise ImproperlyConfigured(f"Unknown LOGBIRD settings: {', '.join(unknown)}.")
    return {name: _import(value) if name in _CALLBACKS | _RESOLVERS else value for name, value in config.items()}


def _import(value: str | Callable[..., Any]) -> Callable[..., Any]:
    return cast(Callable[..., Any], import_string(value)) if isinstance(value, str) else value


def _options(names: set[str]) -> dict[str, Any]:
    return {name.lower(): value for name, value in _config().items() if name in names}


@cache
def get_client() -> Logbird:
    """The client that `audit(request).record(...)` uses, made from `settings.LOGBIRD`."""
    config = _config()
    return Logbird(config.get("ENDPOINT"), config.get("INGEST_KEY"), **_options(_CLIENT_OPTIONS | _CALLBACKS))


def _reload(*, setting: str, **_: object) -> None:
    if setting == "LOGBIRD":
        if get_client.cache_info().currsize:
            # Only tests change settings. What they left behind is dropped.
            with suppress(LogbirdError):
                get_client().close(timeout=0)
        for cached in (_config, get_client, get_outbox):
            cached.cache_clear()


setting_changed.connect(_reload)


def signed_in_user(request: HttpRequest) -> Actor | None:
    """The default actor: the id of the user Django authenticated, or none for an anonymous request."""
    user = getattr(request, "user", None)
    return {"type": "user", "id": str(user.pk)} if user is not None and user.is_authenticated else None


def audit(request: HttpRequest) -> Audit:
    """The request's `Audit`. Every call for the same request shares one operation id.

    The actor and tenant are read when an event is made, after authentication. In an async view, call `record` through
    `sync_to_async`, because `request.user` reads the database.
    """
    existing = getattr(request, "_logbird_audit", None)
    if isinstance(existing, Audit):
        return existing
    resolvers = _options(_RESOLVERS)
    ip = resolvers.pop("ip", None)
    resolvers.setdefault("actor", signed_in_user)
    created = Audit(
        get_client(),
        executor={"type": "api"},
        context=request_context(request.headers, ip=ip(request) if ip else None, **_options(_HEADERS)),
        **{name: lambda resolver=resolver: resolver(request) for name, resolver in resolvers.items()},
    )
    request._logbird_audit = created  # type: ignore[attr-defined]
    return created


def field_values(instance: Model, fields: Sequence[str]) -> dict[str, object]:
    """The named fields of a model instance, for `changes_between`. A foreign key gives its id."""
    return {name: getattr(instance, getattr(instance._meta.get_field(name), "attname", name)) for name in fields}


class DjangoOutbox(Outbox):
    """Stores events with the business write. Needs `"logbird.django"` in INSTALLED_APPS and PostgreSQL."""

    def __init__(self, *, using: str = DEFAULT_DB_ALIAS, **options: Any) -> None:
        super().__init__(**options)
        self._using = using

    def enqueue(self, *events: Mapping[str, object]) -> list[str]:
        """Stores events in the open `transaction.atomic()` block and returns their ids.

        Raises for an event Logbird would refuse, so that the business write fails with it.
        """
        if not connections[self._using].in_atomic_block:
            raise LogbirdError("transaction_required")
        return self._insert(self._execute(), events)

    @contextmanager
    def _transaction(self) -> Iterator[Execute]:
        # Durable, because a claim must be committed before its events are sent.
        with transaction.atomic(using=self._using, durable=True):
            yield self._execute()

    def _execute(self) -> Execute:
        connection = connections[self._using]
        if connection.vendor != "postgresql":
            raise LogbirdError("options_invalid")

        def execute(statement: str, parameters: Mapping[str, object]) -> Sequence[Sequence[Any]]:
            with connection.cursor() as cursor:
                cursor.execute(statement, cast(dict[str, Any], parameters))
                return cast(list[tuple[Any, ...]], cursor.fetchall())

        return execute


@cache
def get_outbox(using: str = DEFAULT_DB_ALIAS) -> DjangoOutbox:
    """The outbox on one database, made from `settings.LOGBIRD`."""
    config = _config()
    options = _options(_CLIENT_OPTIONS)
    return DjangoOutbox(
        using=using, endpoint=config.get("ENDPOINT", ""), ingest_key=config.get("INGEST_KEY", ""), **options
    )
