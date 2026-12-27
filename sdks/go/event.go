// Package logbird records audit events in Logbird and reads the history of one record.
//
// Use the outbox package for an event that must exist if and only if its change does.
package logbird

import (
	"encoding/json"
	"time"
)

// Event is what happened. Only Action is required.
type Event struct {
	// ID is the stable id of the event. [Prepare] generates one when it is empty. Sending the same ID with the same
	// content again never stores a second event.
	ID string `json:"id,omitempty"`
	// Action is a dotted name such as "booking.confirmed".
	Action string `json:"action"`
	// OccurredAt defaults to the time of [Prepare].
	OccurredAt  time.Time `json:"occurredAt,omitzero"`
	Environment string    `json:"environment,omitempty"`
	// Outcome is "success" when empty. Others: "failure", "denied", "partial", "unknown".
	Outcome string `json:"outcome,omitempty"`
	// Severity is "info" when empty. Others: "notice", "warning", "critical".
	Severity     string    `json:"severity,omitempty"`
	Description  string    `json:"description,omitempty"`
	Actor        *Actor    `json:"actor,omitempty"`
	Impersonator *Actor    `json:"impersonator,omitempty"`
	Executor     *Executor `json:"executor,omitempty"`
	Tenant       *Tenant   `json:"tenant,omitempty"`
	// Source is the external system that supplied the change.
	Source   string         `json:"source,omitempty"`
	Targets  []Target       `json:"targets,omitempty"`
	Changes  []Change       `json:"changes,omitempty"`
	Context  Context        `json:"context,omitzero"`
	Metadata map[string]any `json:"metadata,omitempty"`
}

// Actor is who did it, or who acted in their place.
type Actor struct {
	// Type is usually "user", "service", "system", "api_key", "integration" or "anonymous".
	Type  string `json:"type,omitempty"`
	ID    string `json:"id,omitempty"`
	Name  string `json:"name,omitempty"`
	Email string `json:"email,omitempty"`
}

// Executor is the process that ran the action.
type Executor struct {
	// Type is usually "api", "worker", "scheduler", "webhook", "script" or "service".
	Type  string `json:"type,omitempty"`
	ID    string `json:"id,omitempty"`
	Name  string `json:"name,omitempty"`
	JobID string `json:"jobId,omitempty"`
	// Attempt counts from 1.
	Attempt int `json:"attempt,omitempty"`
}

// Tenant is the customer or account the event belongs to.
type Tenant struct {
	ID   string `json:"id"`
	Name string `json:"name,omitempty"`
}

// Target is a record the event is about.
type Target struct {
	Type string `json:"type"`
	ID   string `json:"id"`
	Name string `json:"name,omitempty"`
}

// Change is one field that changed. Leave Before or After nil when that side is not known, and use [Null] when the
// value was null.
type Change struct {
	Field  string `json:"field"`
	Before any    `json:"before,omitempty"`
	After  any    `json:"after,omitempty"`
	// Record is the one record this change belongs to. Leave it nil when you do not know its id.
	Record *Record `json:"record,omitempty"`
	// Commit is what you know about the write. Leave it nil when nothing was checked.
	Commit *Commit `json:"commit,omitempty"`
}

// Null is a known null value of a [Change], as opposed to an absent one.
var Null any = json.RawMessage("null")

// Record names the record of a [Change].
type Record struct {
	Type string `json:"type"`
	ID   string `json:"id"`
	// Version is the version of the record that the write returned.
	Version string `json:"version,omitempty"`
}

// CommitState is what a producer knows about the write behind a [Change].
type CommitState string

const (
	Committed  CommitState = "committed"
	RolledBack CommitState = "rolled_back"
	// CommitUnknown says that the producer looked and could not tell.
	CommitUnknown CommitState = "unknown"
)

// Commit is the state of a write, and an id it can be looked up by.
type Commit struct {
	State CommitState `json:"state"`
	ID    string      `json:"id,omitempty"`
}

// Context links an event to the request, job and event it came from.
type Context struct {
	OperationID   string `json:"operationId,omitempty"`
	ParentEventID string `json:"parentEventId,omitempty"`
	RequestID     string `json:"requestId,omitempty"`
	TraceID       string `json:"traceId,omitempty"`
	IP            string `json:"ip,omitempty"`
	UserAgent     string `json:"userAgent,omitempty"`
}
