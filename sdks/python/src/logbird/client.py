"""Captures events in memory and sends them from one background thread."""

import atexit
import contextlib
import logging
import os
import random
import threading
import time
import weakref
from collections import Counter, deque
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from types import TracebackType
from typing import Any, Literal, Self

from ._http import Endpoint
from .delivery import (
    ENVELOPE_BYTES,
    MAX_REQUEST_BYTES,
    MAX_REQUEST_EVENTS,
    Attempt,
    Delivered,
    IngestWarning,
    Rejected,
    deliver,
)
from .errors import LogbirdError
from .events import BeforeSend, PreparedEvent, Preparer, apply_hook
from .redaction import Redaction

logger = logging.getLogger("logbird")

DropReason = Literal[
    "queue_full", "rejected", "http_error", "too_large", "too_deep", "invalid", "before_send_failed",
    "redaction_failed", "filtered", "callback_reentry", "shutdown",
]  # fmt: skip
_MAX_SEND_SECONDS = 300.0
_REQUEST_SECONDS = 30.0
_MAX_BACKOFF_SECONDS = 30.0
_CLOSING_PAUSE_SECONDS = 0.5
_REASONS: dict[str, DropReason] = {
    "event_too_large": "too_large",
    "input_too_deep": "too_deep",
    "before_send_failed": "before_send_failed",
    "redaction_failed": "redaction_failed",
    "redaction_identifier_invalid": "redaction_failed",
}


@dataclass(frozen=True, slots=True)
class Drop:
    """An event this client gave up on."""

    reason: DropReason
    may_be_stored: bool
    """Whether an earlier attempt may have stored it. Resend it only with the same id and body."""
    event_id: str | None = None
    body: str | None = field(default=None, repr=False)
    """The redacted JSON. None when the event was refused before it was prepared. Keep it out of your logs."""
    code: str | None = None
    status: int | None = None


@dataclass(slots=True, eq=False)
class _Entry:
    sequence: int
    event: PreparedEvent
    size: int
    uncertain: bool = False


class Logbird:
    """Records audit events without waiting for the network.

    `track` never raises and never blocks on delivery. Events wait in memory, so a killed process loses the ones that
    were not sent yet. Use an outbox when that is not acceptable.
    """

    def __init__(
        self,
        endpoint: str | None = None,
        ingest_key: str | None = None,
        *,
        enabled: bool = True,
        defaults: Mapping[str, object] | None = None,
        redaction: Redaction | None = None,
        before_send: BeforeSend | None = None,
        batch_size: int = 100,
        flush_interval: float = 1.0,
        max_retries: int = 5,
        max_queue_size: int = 10_000,
        drop_policy: Literal["oldest", "newest"] = "oldest",
        shutdown_timeout: float = 10.0,
        allow_insecure_http: bool = False,
        on_error: Callable[[LogbirdError], None] | None = None,
        on_drop: Callable[[Drop], None] | None = None,
        on_warning: Callable[[IngestWarning], None] | None = None,
    ) -> None:
        if (
            not 1 <= batch_size <= MAX_REQUEST_EVENTS
            or max_queue_size < 1
            or max_retries < 0
            or flush_interval <= 0
            or shutdown_timeout < 0
            or drop_policy not in ("oldest", "newest")
        ):
            raise LogbirdError("options_invalid")
        self._endpoint = (
            Endpoint.parse(endpoint or "", ingest_key or "", allow_insecure_http=allow_insecure_http)
            if enabled
            else None
        )
        self._prepare = Preparer(defaults, redaction)
        self._before_send = before_send
        self._batch_size = batch_size
        self._interval = flush_interval
        self._max_retries = max_retries
        self._capacity = max_queue_size
        self._drop_policy = drop_policy
        self._shutdown_timeout = shutdown_timeout
        self._on_error, self._on_drop, self._on_warning = on_error, on_drop, on_warning
        self._reset()
        if self._endpoint:
            _forget_after_fork(self)
            self._at_exit = _close_at_exit(self)

    def _reset(self) -> None:
        self._changed = threading.Condition()
        self._queue: deque[_Entry] = deque()
        self._sending: list[_Entry] = []
        self._reporting = False
        self._sequence = 0
        self._failures = 0
        self._last_failure: LogbirdError | None = None
        self._flushing = 0
        self._resume = False
        self._closed = False
        self._abandon = threading.Event()
        self._worker: threading.Thread | None = None
        self._dropped: Counter[DropReason] = Counter()
        self._callback = threading.local()

    @property
    def queue_size(self) -> int:
        return len(self._queue)

    @property
    def dropped(self) -> dict[DropReason, int]:
        """How many events were given up, by reason."""
        with self._changed:
            return dict(self._dropped)

    def track(self, event: Mapping[str, object]) -> str | None:
        """Queues an event and returns its id, or None when it was refused. The reason goes to `on_drop`."""
        if not self._endpoint:
            return None
        if getattr(self._callback, "running", False):
            # A callback that records its own failure would never end.
            with self._changed:
                self._dropped["callback_reentry"] += 1
            return None
        try:
            prepared = self._prepared(event)
        except LogbirdError as error:
            self._report(error)
            self._drop(Drop(_REASONS.get(error.code, "invalid"), may_be_stored=False))
            return None
        if prepared is None:
            self._drop(Drop("filtered", may_be_stored=False))
            return None
        refused: list[Drop] = []
        with self._changed:
            if self._closed:
                refused.append(_drop(prepared, "shutdown"))
            elif len(self._queue) >= self._capacity and self._drop_policy == "newest":
                refused.append(_drop(prepared, "queue_full"))
            else:
                self._sequence += 1
                self._queue.append(_Entry(self._sequence, prepared, len(prepared.body.encode())))
                refused += self._trim()
                if not self._start():
                    refused.append(_drop(self._queue.pop().event, "shutdown"))
                if len(self._queue) >= self._batch_size or len(self._queue) == 1:
                    self._changed.notify_all()
        for drop in refused:
            self._drop(drop)
        return prepared.id if all(drop.event_id != prepared.id for drop in refused) else None

    def _prepared(self, event: Mapping[str, object]) -> PreparedEvent | None:
        try:
            filled = self._prepare.fill(event)
            if self._before_send:
                changed = apply_hook(self._before_send, filled)
                if changed is None:
                    return None
                filled = changed
            return self._prepare.finish(filled)
        except LogbirdError:
            raise
        except Exception as error:
            # Reading the caller's objects can run the caller's code.
            raise LogbirdError("event_invalid") from error

    def flush(self, timeout: float = 30.0) -> None:
        """Waits until every event queued before the call is stored or given up, and its callbacks have run.

        Given-up events were reported to `on_drop`. Raises `LogbirdError` when the retries or the time ran out. The
        events then stay queued and are tried again. Do not call this from a callback.
        """
        if not self._endpoint:
            return
        with self._changed:
            target, failures = self._sequence, self._failures
            self._flushing += 1
            self._resume = True
            self._changed.notify_all()
            try:
                self._changed.wait_for(lambda: self._settled(target) or self._failures != failures, timeout)
                if self._settled(target):
                    return
                waiting = len(self._sending) + len(self._queue)
                cause = self._last_failure if self._failures != failures else None
                raise LogbirdError(
                    cause.code if cause else "flush_timeout",
                    status=cause.status if cause else None,
                    count=waiting,
                    server_code=cause.server_code if cause else None,
                )
            finally:
                self._flushing -= 1

    def close(self, timeout: float | None = None) -> None:
        """Stops capture and sends what is queued, for at most `shutdown_timeout` seconds. Safe to call twice.

        Raises `LogbirdError` when events were left. Each of them was reported to `on_drop` as `shutdown`.
        """
        if not self._endpoint:
            return
        atexit.unregister(self._at_exit)
        with self._changed:
            self._closed = True
            self._changed.notify_all()
            self._changed.wait_for(
                lambda: self._settled(self._sequence) or self._abandon.is_set(),
                self._shutdown_timeout if timeout is None else timeout,
            )
            self._abandon.set()
            left = [_drop(entry.event, "shutdown", entry.uncertain) for entry in (*self._sending, *self._queue)]
            self._sending = []
            self._queue.clear()
            self._changed.notify_all()
        for drop in left:
            self._drop(drop)
        if left:
            raise LogbirdError("shutdown_timeout", count=len(left))

    def __enter__(self) -> Self:
        return self

    def __exit__(
        self, kind: type[BaseException] | None, error: BaseException | None, traceback: TracebackType | None
    ) -> None:
        # The drops are reported either way. An error of the caller's own is not replaced by this one.
        with contextlib.suppress(LogbirdError) if error else contextlib.nullcontext():
            self.close()

    def _settled(self, sequence: int) -> bool:
        if self._reporting:
            return False
        return all(not entries or entries[0].sequence > sequence for entries in (self._sending, self._queue))

    def _trim(self) -> list[Drop]:
        drops = []
        while len(self._queue) > self._capacity:
            entry = self._queue.popleft() if self._drop_policy == "oldest" else self._queue.pop()
            drops.append(_drop(entry.event, "queue_full", entry.uncertain))
        return drops

    def _start(self) -> bool:
        if self._worker is None:
            worker = threading.Thread(target=self._run, name="logbird", daemon=True)
            try:
                worker.start()
            except RuntimeError:
                # The interpreter is shutting down and allows no new thread.
                return False
            self._worker = worker
        return True

    def _run(self) -> None:
        paused = False
        while batch := self._next_batch(paused):
            paused = not self._send(batch)

    def _next_batch(self, paused: bool) -> list[_Entry]:
        """Waits for a full batch, the interval, a flush or the close. Returns nothing when the client is done."""
        with self._changed:
            if paused:
                # Every retry of the last batch failed. A new flush or the close tries again at once.
                self._changed.wait_for(lambda: self._resume or self._closed, _MAX_BACKOFF_SECONDS)
                if self._closed:
                    self._changed.wait_for(self._abandon.is_set, _CLOSING_PAUSE_SECONDS)
            self._changed.wait_for(lambda: self._queue or self._closed)
            self._changed.wait_for(
                lambda: len(self._queue) >= self._batch_size or self._flushing or self._closed, self._interval
            )
            size = ENVELOPE_BYTES
            while self._queue and len(self._sending) < self._batch_size:
                size += self._queue[0].size + 1
                if self._sending and size > MAX_REQUEST_BYTES:
                    break
                self._sending.append(self._queue.popleft())
            return list(self._sending)

    def _send(self, batch: list[_Entry]) -> bool:
        """Retries until every event of the batch is settled. Returns False when it gave up and requeued the rest."""
        assert self._endpoint  # noqa: S101 - the worker runs only for an enabled client
        deadline = time.monotonic() + _MAX_SEND_SECONDS
        retries = 0
        while True:
            left = deadline - time.monotonic()
            attempt = deliver(
                self._endpoint, [entry.event for entry in batch], timeout=max(1.0, min(_REQUEST_SECONDS, left))
            )
            remaining = self._apply(batch, attempt)
            if not remaining:
                return True
            failure = attempt.failure or LogbirdError("ingest_unacknowledged")
            progressed, batch = len(remaining) < len(batch), remaining
            if not _is_transient(failure):
                self._give_up(batch, failure)
                return True
            retries += not progressed
            if retries > self._max_retries or time.monotonic() >= deadline:
                self._requeue(batch, failure)
                return False
            delay = attempt.retry_after
            if delay is None:
                delay = min(_MAX_BACKOFF_SECONDS, 0.25 * 2**retries) * random.uniform(0.5, 1.5)  # noqa: S311
            if self._abandon.wait(min(60.0, delay, max(0.0, deadline - time.monotonic()))):
                return True

    def _apply(self, batch: list[_Entry], attempt: Attempt) -> list[_Entry]:
        """Settles what the answer named, and returns the events that are still open."""
        status = attempt.failure.status if attempt.failure else None
        remaining: list[_Entry] = []
        drops: list[Drop] = []
        warnings: list[IngestWarning] = []
        for entry, outcome in zip(batch, attempt.outcomes, strict=True):
            if isinstance(outcome, Delivered):
                warnings += outcome.warnings
            elif isinstance(outcome, Rejected):
                # These three codes are given before anything is stored.
                refused = outcome.code in ("invalid_event", "invalid_event_id", "duplicate_id_conflict")
                drops.append(_drop(entry.event, "rejected", not refused, code=outcome.code))
            else:
                entry.uncertain |= status is None or not 400 <= status < 500
                remaining.append(entry)
        error = LogbirdError("events_rejected", count=len(drops)) if drops else None
        return remaining if self._finish(remaining, error=error, drops=drops, warnings=warnings) else []

    def _give_up(self, batch: list[_Entry], failure: LogbirdError) -> None:
        drops = [_drop(entry.event, "http_error", entry.uncertain, status=failure.status) for entry in batch]
        self._finish([], error=failure, drops=drops)

    def _requeue(self, batch: list[_Entry], failure: LogbirdError) -> None:
        self._finish([], error=failure, requeue=batch)
        with self._changed:
            self._failures += 1
            self._resume = False
            self._last_failure = failure
            self._changed.notify_all()

    def _finish(
        self,
        remaining: list[_Entry],
        *,
        error: LogbirdError | None = None,
        drops: Sequence[Drop] = (),
        warnings: Sequence[IngestWarning] = (),
        requeue: Sequence[_Entry] = (),
    ) -> bool:
        """Moves the events on, then runs the callbacks. Returns False when `close` already reported these events."""
        with self._changed:
            if self._abandon.is_set():
                return False
            self._sending = remaining
            self._queue.extendleft(reversed(requeue))
            drops = [*drops, *self._trim()]
            self._reporting = True
        if error:
            self._report(error)
        for drop in drops:
            self._drop(drop)
        for warning in warnings:
            self._notify(self._on_warning, warning)
        with self._changed:
            self._reporting = False
            self._changed.notify_all()
        return True

    def _report(self, error: LogbirdError) -> None:
        """Logs a failure and passes it to `on_error`."""
        logger.warning("%s", error)
        self._notify(self._on_error, error)

    def _drop(self, drop: Drop) -> None:
        with self._changed:
            self._dropped[drop.reason] += 1
        self._notify(self._on_drop, drop)

    def _notify(self, callback: Callable[[Any], None] | None, value: object) -> None:
        if not callback:
            return
        self._callback.running = True
        try:
            callback(value)
        except Exception as error:
            # The callback belongs to the application. Its message may hold event content, so only the type is logged.
            logger.error("A Logbird callback raised %s", type(error).__name__)
        finally:
            self._callback.running = False


def _drop(
    event: PreparedEvent,
    reason: DropReason,
    may_be_stored: bool = False,
    *,
    code: str | None = None,
    status: int | None = None,
) -> Drop:
    return Drop(reason, may_be_stored, event.id, event.body, code, status)


def _is_transient(failure: LogbirdError) -> bool:
    if failure.code == "ingest_redirect":
        return False
    return failure.status is None or failure.status < 300 or failure.status == 429 or failure.status >= 500


def _close_at_exit(client: Logbird) -> Callable[[], None]:
    reference = weakref.ref(client)

    def close() -> None:
        # The drops were logged and reported. There is no caller left to raise to.
        with contextlib.suppress(LogbirdError):
            if alive := reference():
                alive.close()

    atexit.register(close)
    return close


def _forget_after_fork(client: Logbird) -> None:
    """A forked child has neither the thread nor the right to resend what its parent still holds."""
    if not hasattr(os, "register_at_fork"):
        return
    reference = weakref.ref(client)

    def reset() -> None:
        if alive := reference():
            alive._reset()

    os.register_at_fork(after_in_child=reset)
