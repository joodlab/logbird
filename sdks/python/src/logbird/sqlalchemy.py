"""The outbox and change lists for SQLAlchemy 2 with psycopg 3."""

from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from typing import Any

from sqlalchemy import Connection, Engine, inspect
from sqlalchemy.orm import InstanceState, Session, object_session

from .changes import changes_between
from .errors import LogbirdError
from .events import Change
from .outbox import DEFAULT_TABLE, Execute, Outbox, outbox_table_sql
from .redaction import Redaction

__all__ = ["DEFAULT_TABLE", "SqlAlchemyOutbox", "model_changes", "outbox_table_sql"]


class SqlAlchemyOutbox(Outbox):
    """Stores events with the business write and sends them through `engine` later."""

    def __init__(
        self,
        engine: Engine,
        *,
        endpoint: str,
        ingest_key: str,
        enabled: bool = True,
        table: str = DEFAULT_TABLE,
        defaults: Mapping[str, object] | None = None,
        redaction: Redaction | None = None,
        batch_size: int = 100,
        allow_insecure_http: bool = False,
    ) -> None:
        super().__init__(
            endpoint=endpoint,
            ingest_key=ingest_key,
            enabled=enabled,
            table=table,
            defaults=defaults,
            redaction=redaction,
            batch_size=batch_size,
            allow_insecure_http=allow_insecure_http,
        )
        _check_dialect(engine)
        self._engine = engine

    def enqueue(self, transaction: Session | Connection, *events: Mapping[str, object]) -> list[str]:
        """Stores events in the open transaction and returns their ids. You commit.

        Raises for an event Logbird would refuse, so that the business write fails with it. With an `AsyncSession`, call
        `await session.run_sync(lambda sync: outbox.enqueue(sync, event))`.
        """
        connection = transaction.connection() if isinstance(transaction, Session) else transaction
        _check_dialect(connection)
        if connection.connection.dbapi_connection.autocommit:  # type: ignore[union-attr]
            raise LogbirdError("transaction_required")
        return self._insert(_executor(connection), events)

    @contextmanager
    def _transaction(self) -> Iterator[Execute]:
        with self._engine.begin() as connection:
            yield _executor(connection)


def _check_dialect(source: Engine | Connection) -> None:
    if (source.dialect.name, source.dialect.driver) not in (("postgresql", "psycopg"), ("postgresql", "psycopg_async")):
        raise LogbirdError("options_invalid")


def _executor(connection: Connection) -> Execute:
    def execute(statement: str, parameters: Mapping[str, object]) -> Sequence[Sequence[Any]]:
        return connection.exec_driver_sql(statement, dict(parameters)).all()

    return execute


def model_changes(instance: object, *, only: Sequence[str]) -> list[Change]:
    """The pending changes of a mapped object, by attribute name. Call it before the flush.

    A new object has only `after` values and one marked for deletion only `before` values. Changes made with SQL, such
    as `session.execute(update(...))`, are not visible here. Raises `ValueError` when an old value was never loaded.
    """
    state: InstanceState[Any] = inspect(instance, raiseerr=True)
    session = object_session(instance)
    if state.persistent and session and instance in session.deleted:
        return changes_between({name: getattr(instance, name) for name in only}, None)
    before: dict[str, object] = {}
    after: dict[str, object] = {}
    for name in only:
        history = state.attrs[name].load_history()
        if state.persistent and history.added and not history.deleted:
            raise ValueError(f"The old value of {name!r} was not loaded. Read the attribute before you assign it.")
        if state.persistent:
            before[name] = next(iter(history.deleted or history.unchanged or ()), None)
        if current := history.added or history.unchanged:
            after[name] = next(iter(current))
    return changes_between(before if state.persistent else None, after)
