"""Failures with a stable code. Messages never hold a key, an event or the server's own text."""

_MESSAGES = {
    "options_invalid": "Invalid Logbird options",
    "event_invalid": "Invalid Logbird event",
    "input_too_deep": "The event is nested too deeply",
    "event_too_large": "The event exceeds 256 KiB",
    "before_send_failed": "before_send failed",
    "capture_failed": "The audit context could not be read",
    "redaction_failed": "Redaction failed",
    "redaction_options_invalid": "Invalid redaction options",
    "redaction_identifier_invalid": "An identifier must be a single value",
    "events_rejected": "Logbird rejected events",
    "ingest_http_error": "Logbird refused the request",
    "ingest_redirect": "Logbird answered with a redirect, which is never followed",
    "ingest_unacknowledged": "Logbird did not answer for every event",
    "ingest_request_failed": "No answer from Logbird",
    "flush_timeout": "Events were still waiting when the flush time ran out",
    "shutdown_timeout": "Events were still waiting when the client closed",
    "transaction_required": "enqueue needs the open transaction of the business write",
    "id_conflict": "An event id is already used with other content",
    "read_http_error": "Logbird refused the read",
    "read_redirect": "Logbird answered with a redirect, which is never followed",
    "read_request_failed": "No answer from Logbird",
    "read_invalid_response": "Logbird's answer was not what this SDK expects",
    "read_window_unverified": "Logbird did not confirm the time window that was asked for",
}


class LogbirdError(Exception):
    """`code` says what failed. `status` is the HTTP status and `count` the number of events, when they apply.

    `server_code` is `ingest_pending` or `ingest_unavailable` when a 503 named one of them.
    """

    def __init__(
        self, code: str, *, status: int | None = None, count: int | None = None, server_code: str | None = None
    ) -> None:
        self.code = code
        self.status = status
        self.count = count
        self.server_code = server_code
        details = "".join(
            f", {name} {value}"
            for name, value in (("HTTP", status), ("events", count), ("server", server_code))
            if value is not None
        )
        super().__init__(f"{_MESSAGES[code]} ({code}{details})")
