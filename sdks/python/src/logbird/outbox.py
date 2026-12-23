"""Stores events in your PostgreSQL transaction and sends them afterwards.

An event exists if and only if the business write commits. A crash, a deploy or an unreachable Logbird delays it but
does not lose it. This module holds the SQL. Use `logbird.sqlalchemy` or `logbird.django`.
"""

import logging
import random
import re
import threading
from abc import ABC, abstractmethod
from collections.abc import Mapping, Sequence
from contextlib import AbstractContextManager
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal, Protocol
from uuid import uuid4

from ._http import Endpoint
from .delivery import ENVELOPE_BYTES, MAX_REQUEST_BYTES, MAX_REQUEST_EVENTS, Attempt, Delivered, Rejected, deliver
from .errors import LogbirdError
from .events import PreparedEvent, Preparer
from .redaction import Redaction

logger = logging.getLogger("logbird")

DEFAULT_TABLE = "logbird_outbox"
_TABLE = re.compile(r"(?:([a-z_][a-z0-9_]{0,62})\.)?([a-z_][a-z0-9_]{0,40})", re.ASCII)
_REQUEST_SECONDS = 30.0
_LEASE_SECONDS = 90.0
_MAX_BACKOFF_SECONDS = 300.0


class Execute(Protocol):
    """Runs one statement with `%(name)s` parameters in the current transaction and returns its rows."""

    def __call__(self, statement: str, parameters: Mapping[str, object], /) -> Sequence[Sequence[Any]]: ...


@dataclass(frozen=True, slots=True)
class DrainSummary:
    delivered: int
    rejected: int
    unsettled: int
    """Answers that left an event pending. An event tried twice counts twice."""
    stopped: Literal["empty", "failure", "signal"]
    failure: LogbirdError | None


@dataclass(frozen=True, slots=True)
class OutboxStats:
    pending: int
    oldest_pending_at: datetime | None
    """Alert on its age. It grows when nothing sends the outbox or Logbird cannot be reached."""
    rejected: int
    """Events Logbird refused and nobody has resolved yet. They are never sent again."""


def _table(name: str) -> tuple[str, str]:
    match = _TABLE.fullmatch(name)
    if not match:
        raise LogbirdError("options_invalid")
    schema, table = match.groups()
    return table, f'"{schema}"."{table}"' if schema else f'"{table}"'


def outbox_table_sql(table: str = DEFAULT_TABLE) -> list[str]:
    """The statements that create the outbox table. Put them into your own migration."""
    name, quoted = _table(table)
    return [
        f"""CREATE TABLE {quoted} (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id text NOT NULL CONSTRAINT "{name}_id_key" UNIQUE,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL DEFAULT 'pending'
    CONSTRAINT "{name}_state_check" CHECK (state IN ('pending', 'delivered', 'rejected')),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_token text,
  attempts integer NOT NULL DEFAULT 0,
  last_attempt_at timestamptz,
  last_error text,
  last_status integer,
  settled_at timestamptz,
  warnings text,
  reject_code text,
  resolved_at timestamptz,
  corrected_by text,
  dismiss_reason text
)""",
        f"""CREATE INDEX "{name}_pending_idx" ON {quoted} (available_at, seq) WHERE state = 'pending'""",
        f"""CREATE INDEX "{name}_delivered_idx" ON {quoted} (settled_at, seq) WHERE state = 'delivered'""",
        f"""CREATE INDEX "{name}_rejected_idx" ON {quoted} (seq) WHERE state = 'rejected'""",
    ]


class Outbox(ABC):
    """The part of an outbox that does not depend on a database library. It needs PostgreSQL."""

    def __init__(
        self,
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
        if not 1 <= batch_size <= MAX_REQUEST_EVENTS:
            raise LogbirdError("options_invalid")
        # A disabled outbox still refuses an invalid event, but stores and sends nothing.
        self._endpoint = (
            Endpoint.parse(endpoint, ingest_key, allow_insecure_http=allow_insecure_http) if enabled else None
        )
        self._prepare = Preparer(defaults, redaction)
        self._batch_size = batch_size
        self._table = _table(table)[1]

    @abstractmethod
    def _transaction(self) -> AbstractContextManager[Execute]:
        """A transaction of its own, which commits when the block ends."""

    def _insert(self, execute: Execute, events: Sequence[Mapping[str, object]]) -> list[str]:
        """Redacts and stores events. The same id with the same content is stored once. Other content raises."""
        prepared = [self._prepare(event) for event in events]
        bodies: dict[str, str] = {}
        for event in prepared:
            if bodies.setdefault(event.id, event.body) != event.body:
                raise LogbirdError("id_conflict")
        if not bodies or not self._endpoint:
            return list(bodies)
        stored = execute(
            f"""INSERT INTO {self._table} (id, body)
            SELECT * FROM unnest(%(ids)s::text[], %(bodies)s::text[])
            ON CONFLICT (id) DO NOTHING RETURNING id""",  # noqa: S608 - the table name is checked by _table
            {"ids": list(bodies), "bodies": list(bodies.values())},
        )
        if len(stored) < len(bodies):
            known = execute(
                f"SELECT id, body FROM {self._table} WHERE id = ANY(%(ids)s::text[])",  # noqa: S608
                {"ids": list(bodies)},
            )
            if {row[0]: row[1] for row in known} != bodies:
                raise LogbirdError("id_conflict")
        return [event.id for event in prepared]

    def drain(self, stop: threading.Event | None = None) -> DrainSummary:
        """Sends the events that are due. Several processes may drain the same table at once.

        Ends when nothing is due, when a whole request failed, or when `stop` is set.
        """
        delivered = rejected = unsettled = 0
        failure: LogbirdError | None = None
        limit = self._batch_size

        def summary(stopped: Literal["empty", "failure", "signal"]) -> DrainSummary:
            return DrainSummary(delivered, rejected, unsettled, stopped, failure)

        while self._endpoint and not (stop and stop.is_set()):
            token = str(uuid4())
            claimed = self._claim(token, limit)
            if not claimed:
                return summary("empty")
            attempt = deliver(self._endpoint, [event for _, _, event in claimed], timeout=_REQUEST_SECONDS)
            # A proxy may allow smaller requests than Logbird. Halve the batch until it fits.
            too_large = attempt.failure is not None and attempt.failure.status == 413 and len(claimed) > 1
            self._settle(token, claimed, attempt, retry_now=too_large)
            now_delivered = sum(isinstance(outcome, Delivered) for outcome in attempt.outcomes)
            now_rejected = sum(isinstance(outcome, Rejected) for outcome in attempt.outcomes)
            delivered += now_delivered
            rejected += now_rejected
            unsettled += len(claimed) - now_delivered - now_rejected
            failure = attempt.failure or failure
            if now_rejected:
                logger.warning("%s", LogbirdError("events_rejected", count=now_rejected))
            if too_large:
                limit = (len(claimed) + 1) // 2
            elif not now_delivered and not now_rejected:
                return summary("failure")
        return summary("signal" if self._endpoint else "empty")

    def run(self, stop: threading.Event, *, interval: float = 1.0) -> None:
        """Drains until `stop` is set. A database or delivery failure is logged and tried again."""
        while not stop.is_set():
            try:
                result = self.drain(stop)
                if result.failure:
                    logger.warning("%s", result.failure)
            except Exception as error:
                # A database error may quote a row, so only its type is logged.
                logger.error("The Logbird outbox could not be read: %s", type(error).__name__)
            stop.wait(interval)

    def stats(self) -> OutboxStats:
        """The backlog. Raises when the database cannot answer, which is not the same as an empty outbox."""
        with self._transaction() as execute:
            [row] = execute(
                f"""SELECT count(*) FILTER (WHERE state = 'pending'), min(created_at) FILTER (WHERE state = 'pending'),
                count(*) FILTER (WHERE state = 'rejected' AND resolved_at IS NULL)
                FROM {self._table} WHERE state IN ('pending', 'rejected')""",  # noqa: S608
                {},
            )
        return OutboxStats(*row)

    def resolve(self, event_id: str, *, reason: str, corrected_by: str | None = None) -> bool:
        """Closes a rejected event after someone looked at it. The row stays.

        `corrected_by` is the id of the event you stored instead. Returns False when there was nothing to close.
        """
        if not reason.strip():
            raise ValueError("A rejected event is resolved with a reason.")
        with self._transaction() as execute:
            rows = execute(
                f"""UPDATE {self._table} SET resolved_at = now(), dismiss_reason = %(reason)s,
                corrected_by = %(corrected_by)s::text
                WHERE id = %(id)s AND state = 'rejected' AND resolved_at IS NULL RETURNING id""",  # noqa: S608
                {"id": event_id, "reason": reason, "corrected_by": corrected_by},
            )
        return bool(rows)

    def prune(self, delivered_before: datetime, *, limit: int = 10_000) -> int:
        """Deletes up to `limit` delivered rows settled before a time. Never deletes a pending or rejected event."""
        if delivered_before.utcoffset() is None:
            raise ValueError("The time needs a time zone, for example datetime.now(UTC).")
        with self._transaction() as execute:
            rows = execute(
                f"""DELETE FROM {self._table} WHERE seq IN (
                  SELECT seq FROM {self._table} WHERE state = 'delivered' AND settled_at < %(before)s::timestamptz
                  ORDER BY settled_at, seq LIMIT %(limit)s::int
                ) AND state = 'delivered' RETURNING seq""",  # noqa: S608
                {"before": delivered_before.astimezone(UTC), "limit": limit},
            )
        return len(rows)

    def _claim(self, token: str, limit: int) -> list[tuple[int, int, PreparedEvent]]:
        """Leases the due events that fit one request.

        SKIP LOCKED keeps concurrent drains apart, and a crashed one loses its lease. An event whose requests keep being
        refused is sent alone, so that it cannot hold back the others.
        """
        with self._transaction() as execute:
            rows = execute(
                f"""WITH due AS (
                  SELECT seq, available_at,
                    CASE WHEN attempts >= 3 AND last_status IN (400, 403, 422, 500) THEN %(budget)s::int
                      ELSE octet_length(body) + 1 END AS bytes
                  FROM {self._table} WHERE state = 'pending' AND available_at <= now()
                  ORDER BY available_at, seq LIMIT %(limit)s::int FOR UPDATE SKIP LOCKED
                ), sized AS (SELECT seq, sum(bytes) OVER (ORDER BY available_at, seq) AS total FROM due)
                UPDATE {self._table} o SET lease_token = %(token)s, last_attempt_at = now(), attempts = attempts + 1,
                  available_at = now() + %(lease)s::float8 * interval '1 second'
                FROM sized WHERE o.seq = sized.seq AND sized.total <= %(budget)s::int
                RETURNING o.seq, o.attempts, o.id, o.body""",  # noqa: S608
                {"token": token, "limit": limit, "lease": _LEASE_SECONDS, "budget": MAX_REQUEST_BYTES - ENVELOPE_BYTES},
            )
        claimed = [(seq, attempts, PreparedEvent(event_id, body)) for seq, attempts, event_id, body in rows]
        return sorted(claimed, key=lambda row: row[0])

    def _settle(
        self, token: str, claimed: Sequence[tuple[int, int, PreparedEvent]], attempt: Attempt, *, retry_now: bool
    ) -> None:
        failure = attempt.failure
        columns: dict[str, list[Any]] = {
            name: [] for name in ("seq", "state", "error", "status", "reject", "warnings", "delay")
        }
        for (seq, attempts, _), outcome in zip(claimed, attempt.outcomes, strict=True):
            row: dict[str, Any] = {"seq": seq, "state": "pending", "delay": 0.0}
            if isinstance(outcome, Delivered):
                row |= {
                    "state": "delivered",
                    "warnings": ",".join(w.code or "adjusted" for w in outcome.warnings) or None,
                }
            elif isinstance(outcome, Rejected):
                row |= {"state": "rejected", "reject": outcome.code or "unknown"}
            else:
                if failure:
                    row |= {"error": failure.server_code or failure.code, "status": failure.status}
                if not retry_now:
                    row["delay"] = _retry_delay(attempts, attempt.retry_after)
            for name, values in columns.items():
                values.append(row.get(name))
        with self._transaction() as execute:
            # A delivery is a fact even when the lease ran out first. Other results count only while the lease is ours.
            execute(
                f"""UPDATE {self._table} o SET state = r.state, lease_token = NULL, last_error = r.error,
                  last_status = r.status, reject_code = r.reject, warnings = r.warnings,
                  settled_at = CASE WHEN r.state <> 'pending' THEN now() END,
                  available_at = now() + r.delay * interval '1 second'
                FROM unnest(%(seq)s::bigint[], %(state)s::text[], %(error)s::text[], %(status)s::int[],
                  %(reject)s::text[], %(warnings)s::text[], %(delay)s::float8[])
                  AS r(seq, state, error, status, reject, warnings, delay)
                WHERE o.seq = r.seq AND ((o.state = 'pending' AND o.lease_token = %(token)s)
                  OR (r.state = 'delivered' AND o.state <> 'delivered'))
                RETURNING o.seq""",  # noqa: S608
                {**columns, "token": token},
            )


def _retry_delay(attempts: int, retry_after: float | None) -> float:
    seconds = retry_after if retry_after is not None else 2.0 ** min(attempts - 1, 20)
    return min(_MAX_BACKOFF_SECONDS, seconds) * random.uniform(1, 1.25)  # noqa: S311
