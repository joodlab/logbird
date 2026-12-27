package logbird

import "context"

// Scope is what every event of one request or job has in common. Take the actor and the tenant from a session your
// server verified, never from a header, a parameter or a body.
//
// It marshals to JSON, so it can be stored with a background job: the job's events then belong to the same operation.
type Scope struct {
	Actor        *Actor    `json:"actor,omitempty"`
	Impersonator *Actor    `json:"impersonator,omitempty"`
	Tenant       *Tenant   `json:"tenant,omitempty"`
	Executor     *Executor `json:"executor,omitempty"`
	Context      Context   `json:"context,omitzero"`
}

type scopeKey struct{}

// NewContext returns a context that carries the scope.
func NewContext(ctx context.Context, scope Scope) context.Context {
	return context.WithValue(ctx, scopeKey{}, scope)
}

// FromContext returns the scope of ctx, or an empty one.
func FromContext(ctx context.Context) Scope {
	scope, _ := ctx.Value(scopeKey{}).(Scope)
	return scope
}

// Job returns the scope for one attempt of a background job that parentEventID caused. The address and browser of the
// original request are left out, because the job did not come from them.
func (s Scope) Job(executor Executor, parentEventID string) Scope {
	s.Executor = &executor
	s.Context.IP, s.Context.UserAgent = "", ""
	if parentEventID != "" {
		s.Context.ParentEventID = parentEventID
	}
	return s
}

// Apply returns the event with the empty parts filled in from the scope. What the event states itself wins.
func (s Scope) Apply(event Event) Event {
	if event.Actor == nil {
		event.Actor = s.Actor
	}
	if event.Impersonator == nil {
		event.Impersonator = s.Impersonator
	}
	if event.Tenant == nil {
		event.Tenant = s.Tenant
	}
	if event.Executor == nil {
		event.Executor = s.Executor
	}
	fill := func(value *string, from string) {
		if *value == "" {
			*value = from
		}
	}
	fill(&event.Context.OperationID, s.Context.OperationID)
	fill(&event.Context.ParentEventID, s.Context.ParentEventID)
	fill(&event.Context.RequestID, s.Context.RequestID)
	fill(&event.Context.TraceID, s.Context.TraceID)
	fill(&event.Context.IP, s.Context.IP)
	fill(&event.Context.UserAgent, s.Context.UserAgent)
	return event
}
