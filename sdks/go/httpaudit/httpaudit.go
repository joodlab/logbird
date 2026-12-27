// Package httpaudit gives every event of an HTTP request the same verified identity and operation.
package httpaudit

import (
	"context"
	"net/http"
	"regexp"
	"strings"
	"time"

	logbird "github.com/joodlab/logbird/sdks/go"
)

// recordTimeout bounds Options.Record, which runs after the client may have gone.
const recordTimeout = 5 * time.Second

// Options configures [Middleware].
type Options struct {
	// Identify returns the actor and tenant of the session your server verified. It runs before the handler, so put
	// your authentication middleware outside this one. Never read a tenant or an actor from a header, a parameter or
	// the body. Correlation ids in the result are ignored.
	Identify func(*http.Request) logbird.Scope
	// ClientIP returns the address to record. Nil records none: behind a proxy, RemoteAddr is the proxy, and a
	// forwarded header can be trusted only when your proxy sets it.
	ClientIP func(*http.Request) string
	// TrustIDs takes the operation and request id from the headers X-Logbird-Operation and X-Request-Id. Set it only
	// behind a proxy of yours that sets or removes them.
	TrustIDs bool
	// Record stores one event for each POST, PUT, PATCH and DELETE request, after its handler ran. Nil records none:
	// the changes that handlers record are usually enough.
	Record func(context.Context, logbird.Event) error
	// OnError is told when Record fails. The response is already sent by then.
	OnError func(context.Context, error)
}

// Middleware puts a [logbird.Scope] in the context of each request. Handlers and the outbox package read it from there.
func Middleware(options Options) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var scope logbird.Scope
			if options.Identify != nil {
				scope = options.Identify(r)
			}
			scope.Context = logbird.Context{
				OperationID: inboundID(r, "X-Logbird-Operation", options.TrustIDs),
				RequestID:   inboundID(r, "X-Request-Id", options.TrustIDs),
				TraceID:     traceID(r.Header.Get("Traceparent")),
				UserAgent:   truncate(r.UserAgent(), 1024),
			}
			if options.ClientIP != nil {
				scope.Context.IP = options.ClientIP(r)
			}
			r = r.WithContext(logbird.NewContext(r.Context(), scope))
			if options.Record == nil || !changes(r.Method) {
				next.ServeHTTP(w, r)
				return
			}

			started := time.Now()
			response := &recorder{ResponseWriter: w}
			finished := false
			// Deferred, so that a panic is recorded too. It continues to the server unchanged.
			defer func() {
				status := response.status
				if status == 0 {
					status = http.StatusOK
				}
				if !finished {
					status = http.StatusInternalServerError
				}
				event := logbird.Event{
					Action:   "http." + strings.ToLower(r.Method),
					Metadata: map[string]any{"path": r.URL.Path, "status": status, "durationMs": time.Since(started).Milliseconds()},
				}
				if status >= 400 {
					event.Outcome = "failure"
				}
				ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), recordTimeout)
				defer cancel()
				if err := options.Record(ctx, scope.Apply(event)); err != nil && options.OnError != nil {
					options.OnError(ctx, err)
				}
			}()
			next.ServeHTTP(response, r)
			finished = true
		})
	}
}

func changes(method string) bool {
	return method == http.MethodPost || method == http.MethodPut || method == http.MethodPatch || method == http.MethodDelete
}

var safeID = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,256}$`)

func inboundID(r *http.Request, header string, trusted bool) string {
	if id := r.Header.Get(header); trusted && safeID.MatchString(id) {
		return id
	}
	return logbird.NewID()
}

var traceparent = regexp.MustCompile(`^([\da-f]{2})-([\da-f]{32})-([\da-f]{16})-[\da-f]{2}(-.*)?$`)

// traceID reads a well-formed W3C traceparent header.
func traceID(header string) string {
	match := traceparent.FindStringSubmatch(header)
	if match == nil || match[1] == "ff" || match[1] == "00" && match[4] != "" ||
		strings.Trim(match[2], "0") == "" || strings.Trim(match[3], "0") == "" {
		return ""
	}
	return match[2]
}

func truncate(text string, length int) string {
	if len(text) > length {
		return strings.ToValidUTF8(text[:length], "")
	}
	return text
}

// recorder remembers the status of a response.
type recorder struct {
	http.ResponseWriter
	status int
}

func (r *recorder) WriteHeader(status int) {
	if r.status == 0 && (status >= 200 || status == http.StatusSwitchingProtocols) {
		r.status = status
	}
	r.ResponseWriter.WriteHeader(status)
}

func (r *recorder) Write(content []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	return r.ResponseWriter.Write(content)
}

// Unwrap lets http.ResponseController reach the server's writer.
func (r *recorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

// Flush keeps handlers working that test for an http.Flusher.
func (r *recorder) Flush() { _ = http.NewResponseController(r.ResponseWriter).Flush() }
