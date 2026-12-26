package logbird

import (
	"errors"
	"fmt"
)

var (
	// ErrRejected says that Logbird refused at least one event for good. Sending it again gives the same answer.
	ErrRejected = errors.New("logbird: event rejected")
	// ErrUnsettled says that Logbird did not confirm at least one event. It may or may not be stored. Keep its
	// [Prepared] form: sending the same bytes again is safe and never stores it twice.
	ErrUnsettled = errors.New("logbird: event not confirmed")
)

// Error is a failure with a stable code. Its message never holds a key, event content or text from the server.
type Error struct {
	// Code is one of "event_invalid", "event_too_large", "redaction_failed", "redaction_options_invalid",
	// "config_invalid", "ingest_http_error", "ingest_redirect", "ingest_unacknowledged", "ingest_request_failed", "ingest_timeout", "read_http_error",
	// "read_redirect", "read_invalid_response", "read_request_failed", "read_timeout" or "query_invalid".
	Code string
	// Status is the HTTP status, or 0 without an answer.
	Status int
	// ServerCode is "ingest_pending" or "ingest_unavailable" when Logbird asked to be called again.
	ServerCode string
	detail     string
	cause      error
}

func (e *Error) Error() string {
	text := "logbird: " + e.Code
	if e.ServerCode != "" {
		text += " " + e.ServerCode
	}
	if e.Status != 0 {
		text += fmt.Sprintf(" (HTTP %d)", e.Status)
	}
	if e.detail != "" {
		text += ": " + e.detail
	}
	return text
}

// Unwrap returns the underlying error, such as [context.Canceled] or a network error.
func (e *Error) Unwrap() error { return e.cause }
