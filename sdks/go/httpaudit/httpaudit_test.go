package httpaudit

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	logbird "github.com/joodlab/logbird/sdks/go"
)

func identify(*http.Request) logbird.Scope {
	return logbird.Scope{Actor: &logbird.Actor{Type: "user", ID: "usr_lina"}, Tenant: &logbird.Tenant{ID: "azure-hotels"}}
}

func serve(options Options, method string, headers map[string]string, handler http.HandlerFunc) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, "/bookings/bkg_101?token=fictional", nil)
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	response := httptest.NewRecorder()
	Middleware(options)(handler).ServeHTTP(response, request)
	return response
}

func TestScope(t *testing.T) {
	headers := map[string]string{
		"X-Logbird-Operation": "op_1", "X-Request-Id": "req_1", "X-Forwarded-For": "192.0.2.1", "X-Tenant": "cedar-inn",
		"User-Agent": strings.Repeat("é", 600), "Traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
	}
	var scope logbird.Scope
	handler := func(_ http.ResponseWriter, r *http.Request) { scope = logbird.FromContext(r.Context()) }
	serve(Options{Identify: identify}, "GET", headers, handler)
	if scope.Tenant.ID != "azure-hotels" || scope.Context.TraceID != "4bf92f3577b34da6a3ce929d0e0e4736" || scope.Context.IP != "" || len(scope.Context.UserAgent) != 1024 {
		t.Errorf("got %+v", scope)
	}
	if len(scope.Context.OperationID) != 36 || len(scope.Context.RequestID) != 36 {
		t.Errorf("the caller chose an id: %+v", scope.Context)
	}
	serve(Options{TrustIDs: true, ClientIP: func(*http.Request) string { return "192.0.2.7" }}, "GET", headers, handler)
	if scope.Context.OperationID != "op_1" || scope.Context.RequestID != "req_1" || scope.Context.IP != "192.0.2.7" || scope.Actor != nil {
		t.Errorf("got %+v", scope)
	}
}

func TestTraceID(t *testing.T) {
	const trace, span = "4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7"
	for header, want := range map[string]string{
		"00-" + trace + "-" + span + "-01": trace, "cc-" + trace + "-" + span + "-01-more": trace, "00-" + trace + "-" + span + "-01-more": "",
		"ff-" + trace + "-" + span + "-01": "", "00-" + strings.Repeat("0", 32) + "-" + span + "-01": "", "00-" + trace + "-0000000000000000-01": "", "": "",
	} {
		if got := traceID(header); got != want {
			t.Errorf("%q: got %q, want %q", header, got, want)
		}
	}
}

func TestRecord(t *testing.T) {
	var events []logbird.Event
	var failures []error
	options := Options{
		Identify: identify,
		Record: func(ctx context.Context, event logbird.Event) error {
			if ctx.Err() != nil {
				t.Error("the context of the request ended the recording")
			}
			events = append(events, event)
			return errors.New("no database")
		},
		OnError: func(_ context.Context, err error) { failures = append(failures, err) },
	}
	serve(options, "GET", nil, func(http.ResponseWriter, *http.Request) {})
	serve(options, "POST", nil, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusEarlyHints)
		w.WriteHeader(http.StatusConflict)
		w.(http.Flusher).Flush()
	})
	serve(options, "DELETE", nil, func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("x")) })
	func() {
		defer func() {
			if recover() != "boom" {
				t.Error("the panic did not reach the server")
			}
		}()
		serve(options, "PATCH", nil, func(http.ResponseWriter, *http.Request) { panic("boom") })
	}()

	if len(events) != 3 || len(failures) != 3 {
		t.Fatalf("recorded %d events and %d failures", len(events), len(failures))
	}
	for index, want := range []struct {
		action, outcome string
		status          int
	}{{"http.post", "failure", 409}, {"http.delete", "", 200}, {"http.patch", "failure", 500}} {
		event := events[index]
		if event.Action != want.action || event.Outcome != want.outcome || event.Metadata["status"] != want.status ||
			event.Metadata["path"] != "/bookings/bkg_101" || event.Tenant.ID != "azure-hotels" || event.Context.OperationID == "" {
			t.Errorf("got %+v, want %+v", event, want)
		}
	}
}
