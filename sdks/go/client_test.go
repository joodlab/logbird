package logbird

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

type transport func(*http.Request) (*http.Response, error)

func (t transport) RoundTrip(request *http.Request) (*http.Response, error) { return t(request) }

func reply(status int, body string, headers ...string) *http.Response {
	response := &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body))}
	for index := 0; index < len(headers); index += 2 {
		response.Header.Set(headers[index], headers[index+1])
	}
	return response
}

func newTestClient(t *testing.T, config Config, answer transport) *Client {
	t.Helper()
	config.Endpoint, config.IngestKey, config.HTTPClient = "https://logbird.example.test/audit/", "fictional-key", &http.Client{Transport: answer}
	client, err := NewClient(config)
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func sentIDs(t *testing.T, request *http.Request) (ids []string) {
	t.Helper()
	var body struct{ Events []struct{ ID string } }
	if err := json.NewDecoder(request.Body).Decode(&body); err != nil {
		t.Error(err)
	}
	for _, event := range body.Events {
		ids = append(ids, event.ID)
	}
	return ids
}

func accept(ids []string) *http.Response {
	body, _ := json.Marshal(map[string]any{"accepted": len(ids), "ids": ids, "rejected": []any{}, "warnings": []any{}})
	return reply(202, string(body))
}

// TestAcknowledge checks what an answer may settle. U, D and R stand for unsettled, delivered and rejected.
func TestAcknowledge(t *testing.T) {
	for _, test := range []struct{ name, sent, answer, want string }{
		{"all", "a b", `{"accepted":2,"ids":["a","b"],"rejected":[],"warnings":[]}`, "D D"},
		{"no warnings from an older server", "a", `{"accepted":1,"ids":["a"],"rejected":[]}`, "D"},
		{"some", "a b c", `{"accepted":1,"ids":["a"],"rejected":[{"index":1,"reason":"x","code":"invalid_event"}],"warnings":[]}`, "D R:invalid_event U"},
		{"new code", "a", `{"accepted":0,"ids":[],"rejected":[{"index":0,"reason":"x","code":"new"}]}`, "R:unknown"},
		{"not checked", "a b", `{"accepted":1,"ids":["b"],"rejected":[{"index":0,"reason":"x","code":"unverified_after_parse_failure"}]}`, "U D"},
		{"wrong count", "a", `{"accepted":2,"ids":["a"],"rejected":[]}`, "U"},
		{"fractional count", "a", `{"accepted":1.5,"ids":["a"],"rejected":[]}`, "U"},
		{"fractional count keeps a rejection", "a b", `{"accepted":1.5,"ids":["a"],"rejected":[{"index":1,"reason":"x","code":"invalid_event"}]}`, "U R:invalid_event"},
		{"count as text", "a", `{"accepted":"1","ids":["a"],"rejected":[]}`, "U"},
		{"no count", "a", `{"ids":["a"],"rejected":[]}`, "U"},
		{"huge count", "a", `{"accepted":1e300,"ids":["a"],"rejected":[]}`, "U"},
		{"foreign id", "a b", `{"accepted":2,"ids":["a","z"],"rejected":[]}`, "U U"},
		{"foreign id keeps a rejection", "a b", `{"accepted":1,"ids":["z"],"rejected":[{"index":0,"reason":"x","code":"invalid_event"}]}`, "R:invalid_event U"},
		{"rejection out of range", "a", `{"accepted":1,"ids":["a"],"rejected":[{"index":1,"reason":"x"}]}`, "U"},
		{"rejection at half an index", "a", `{"accepted":1,"ids":["a"],"rejected":[{"index":0.5,"reason":"x"}]}`, "U"},
		{"rejected twice", "a b", `{"accepted":1,"ids":["b"],"rejected":[{"index":0,"reason":"x"},{"index":0,"reason":"x"}]}`, "R:unknown U"},
		{"accepted and rejected", "a", `{"accepted":1,"ids":["a"],"rejected":[{"index":0,"reason":"x","code":"invalid_event"}]}`, "R:invalid_event"},
		{"same id, both stored", "a a", `{"accepted":2,"ids":["a","a"],"rejected":[]}`, "D D"},
		{"same id, one stored", "a a b", `{"accepted":2,"ids":["a","b"],"rejected":[]}`, "U U D"},
		{"same id, one rejected", "a a", `{"accepted":1,"ids":["a"],"rejected":[{"index":1,"reason":"x","code":"duplicate_id_conflict"}]}`, "D R:duplicate_id_conflict"},
		{"not JSON", "a", `<html>`, "U"},
		{"null", "a", `null`, "U"},
	} {
		check(t, test.name, test.sent, test.answer, test.want, false)
	}
	for _, test := range []struct{ name, sent, answer, want string }{
		{"pending", "a b", `{"accepted":1,"ids":["a"],"rejected":[],"warnings":[],"indices":[1],"eventIds":["b"]}`, "D U"},
		{"fractional count", "a b", `{"accepted":1.5,"ids":["a"],"rejected":[],"warnings":[],"indices":[1],"eventIds":["b"]}`, "U U"},
		{"fractional count keeps a rejection", "a b c", `{"accepted":1.5,"ids":["a"],"rejected":[{"index":2,"reason":"x","code":"invalid_event"}],"warnings":[],"indices":[1],"eventIds":["b"]}`, "U U R:invalid_event"},
		{"no count", "a b", `{"ids":["a"],"rejected":[],"warnings":[],"indices":[1],"eventIds":["b"]}`, "U U"},
		{"no positions", "a b", `{"accepted":1,"ids":["a"],"rejected":[],"warnings":[]}`, "U U"},
		{"no warnings", "a b", `{"accepted":1,"ids":["a"],"rejected":[],"indices":[1],"eventIds":["b"]}`, "U U"},
		{"wrong id at a position", "a b", `{"accepted":1,"ids":["a"],"rejected":[],"warnings":[],"indices":[1],"eventIds":["a"]}`, "U U"},
		{"incomplete", "a b c", `{"accepted":1,"ids":["a"],"rejected":[],"warnings":[],"indices":[1],"eventIds":["b"]}`, "U U U"},
		{"same id, second pending", "a a", `{"accepted":1,"ids":["a"],"rejected":[],"warnings":[],"indices":[1],"eventIds":["a"]}`, "D U"},
	} {
		check(t, "503 "+test.name, test.sent, test.answer, test.want, true)
	}
}

func check(t *testing.T, name, sent, answer, want string, partial bool) {
	t.Helper()
	var results []Result
	for _, id := range strings.Fields(sent) {
		results = append(results, Result{Prepared: Prepared{ID: id}})
	}
	acknowledge([]byte(answer), results, partial)
	var got []string
	for _, result := range results {
		state := map[State]string{Unsettled: "U", Delivered: "D", Rejected: "R:"}[result.State]
		got = append(got, state+result.RejectCode)
	}
	if text := strings.Join(got, " "); text != want {
		t.Errorf("%s: got %s, want %s", name, text, want)
	}
}

func TestWarnings(t *testing.T) {
	results := []Result{{Prepared: Prepared{ID: "a"}}, {Prepared: Prepared{ID: "b"}}}
	acknowledge([]byte(`{"accepted":1,"ids":["a"],"rejected":[],"warnings":[{"index":0,"reason":"x","code":"targets_truncated"},
		{"index":0,"reason":"x"},{"index":0,"reason":"x","code":"Not a code"},{"index":0},{"index":1,"reason":"x"}]}`), results, false)
	if want := []string{"targets_truncated", "adjusted", "adjusted"}; !reflect.DeepEqual(results[0].Warnings, want) || results[1].Warnings != nil {
		t.Errorf("got %v and %v", results[0].Warnings, results[1].Warnings)
	}
}

func TestSendRetriesOnlyWhatIsUnsettled(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var bodies []string
		started := time.Now()
		client := newTestClient(t, Config{}, func(request *http.Request) (*http.Response, error) {
			for header, want := range map[string]string{"Authorization": "Bearer fictional-key", "Logbird-Retry": "subset", "X-Logbird-Sdk": "go/" + Version} {
				if got := request.Header.Get(header); got != want {
					t.Errorf("%s: %q", header, got)
				}
			}
			if request.URL.String() != "https://logbird.example.test/audit/v1/events" {
				t.Error(request.URL)
			}
			body, _ := io.ReadAll(request.Body)
			bodies = append(bodies, string(body))
			switch len(bodies) {
			case 1:
				return nil, errors.New("connection reset")
			case 2:
				return reply(503, `{"error":{"code":"ingest_pending","message":"x","details":{"accepted":1,"ids":["a"],
					"rejected":[{"index":1,"reason":"x","code":"duplicate_id_conflict"}],"warnings":[],"indices":[2],"eventIds":["c"]}}}`, "Retry-After", "60"), nil
			default:
				return accept([]string{"c"}), nil
			}
		})
		results, err := client.Send(t.Context(), Event{ID: "a", Action: "x"}, Event{ID: "b", Action: "x"}, Event{ID: "c", Action: "x"})
		if !errors.Is(err, ErrRejected) || errors.Is(err, ErrUnsettled) {
			t.Errorf("got %v", err)
		}
		if results[0].State != Delivered || results[1].RejectCode != "duplicate_id_conflict" || results[2].State != Delivered {
			t.Errorf("got %+v", results)
		}
		if len(bodies) != 3 || bodies[0] != bodies[1] || bodies[2] != `{"events":[`+results[2].Body+`]}` {
			t.Errorf("sent %q", bodies)
		}
		if waited := time.Since(started); waited < 61*time.Second || waited > 77*time.Second {
			t.Errorf("waited %v, not about 1 s and then the 60 s that Logbird asked for", waited)
		}
	})
}

func TestSendIsHonestAboutFailure(t *testing.T) {
	for _, test := range []struct {
		name     string
		answer   *http.Response
		code     string
		requests int
	}{
		{"wrong key", reply(401, `{"error":{"message":"server text"}}`), "ingest_http_error", 1},
		{"redirect", reply(307, "", "Location", "https://elsewhere.example.test/"), "ingest_redirect", 1},
		{"outage", reply(502, "server text"), "ingest_http_error", 3},
		{"accepted without a receipt", reply(202, `{}`), "ingest_unacknowledged", 3},
		{"a page instead of Logbird", reply(200, "<html>server text"), "ingest_unacknowledged", 3},
	} {
		t.Run(test.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				requests := 0
				client := newTestClient(t, Config{Attempts: 3}, func(*http.Request) (*http.Response, error) {
					requests++
					return test.answer, nil
				})
				results, err := client.Send(t.Context(), Event{Action: "x"})
				var failure *Error
				if !errors.Is(err, ErrUnsettled) || !errors.As(err, &failure) || failure.Code != test.code || requests != test.requests {
					t.Errorf("%v after %d requests", err, requests)
				}
				if results[0].State != Unsettled || results[0].Body == "" {
					t.Errorf("got %+v", results[0])
				}
				if text := err.Error(); strings.Contains(text, "server text") || strings.Contains(text, "fictional-key") {
					t.Errorf("the error leaks: %s", text)
				}
			})
		})
	}
}

func TestSendStopsWithItsContext(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		requests := 0
		client := newTestClient(t, Config{Timeout: 10 * time.Second}, func(request *http.Request) (*http.Response, error) {
			requests++
			<-request.Context().Done()
			return nil, request.Context().Err()
		})
		ctx, cancel := context.WithCancel(t.Context())
		time.AfterFunc(time.Second, cancel)
		_, err := client.Send(ctx, Event{Action: "x"})
		if !errors.Is(err, ErrUnsettled) || !errors.Is(err, context.Canceled) || requests != 1 {
			t.Errorf("canceled: %v after %d requests", err, requests)
		}

		started := time.Now()
		ctx, cancel = context.WithTimeout(t.Context(), 10500*time.Millisecond)
		defer cancel()
		_, err = client.Send(ctx, Event{Action: "x"})
		var failure *Error
		if !errors.As(err, &failure) || failure.Code != "ingest_timeout" || !errors.Is(err, context.DeadlineExceeded) || requests != 2 {
			t.Errorf("deadline: %v after %d requests", err, requests)
		}
		if waited := time.Since(started); waited != 10*time.Second {
			t.Errorf("waited %v although the next attempt could not start in time", waited)
		}
	})
}

func TestSendSplitsLargeBatches(t *testing.T) {
	var sizes []int
	client := newTestClient(t, Config{}, func(request *http.Request) (*http.Response, error) {
		if request.ContentLength > maxRequestBytes {
			t.Errorf("a request of %d bytes", request.ContentLength)
		}
		ids := sentIDs(t, request)
		sizes = append(sizes, len(ids))
		return accept(ids), nil
	})
	small := make([]Event, 1001)
	for index := range small {
		small[index].Action = "x"
	}
	large := make([]Event, 21)
	for index := range large {
		large[index] = Event{Action: "x", Metadata: map[string]any{"note": strings.Repeat("n", 255<<10)}}
	}
	for _, events := range [][]Event{small, large, nil} {
		if _, err := client.Send(t.Context(), events...); err != nil {
			t.Error(err)
		}
	}
	if want := []int{1000, 1, 20, 1}; !reflect.DeepEqual(sizes, want) {
		t.Errorf("got %v, want %v", sizes, want)
	}
}

// TestRedirect uses the real transport: the key must not follow a redirect.
func TestRedirect(t *testing.T) {
	followed := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		followed = followed || r.URL.Path == "/elsewhere"
		http.Redirect(w, r, "/elsewhere", http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	client, err := NewClient(Config{Endpoint: server.URL, IngestKey: "fictional", HTTPClient: server.Client()})
	if err != nil {
		t.Fatal(err)
	}
	attempt := client.Deliver(t.Context(), []Prepared{{ID: "a", Body: `{}`}})
	if attempt.Err == nil || attempt.Err.Code != "ingest_redirect" || followed {
		t.Errorf("got %v, followed %v", attempt.Err, followed)
	}
}

func TestVersion(t *testing.T) {
	content, err := os.ReadFile("../../package.json")
	if err != nil {
		t.Fatal(err)
	}
	var repository struct{ Version string }
	if err := json.Unmarshal(content, &repository); err != nil || repository.Version != Version {
		t.Errorf("Version is %s, the repository has %s (%v)", Version, repository.Version, err)
	}
}

func TestEndpoint(t *testing.T) {
	for _, endpoint := range []string{"", "logbird.example.test", "ftp://a.example.test", "https://user:hidden@a.example.test", "https://a.example.test?x=1"} {
		_, err := NewClient(Config{Endpoint: endpoint, IngestKey: "fictional"})
		if err == nil || strings.Contains(err.Error(), "hidden") {
			t.Errorf("%q: %v", endpoint, err)
		}
	}
	if _, err := NewClient(Config{Endpoint: "https://a.example.test"}); err == nil {
		t.Error("no key was accepted")
	}
}

func TestScope(t *testing.T) {
	scope := Scope{
		Actor: &Actor{Type: "user", ID: "usr_lina"}, Tenant: &Tenant{ID: "azure-hotels"},
		Context: Context{OperationID: "op_1", RequestID: "req_1", IP: "192.0.2.1", UserAgent: "browser"},
	}
	stored, err := json.Marshal(scope)
	if err != nil {
		t.Fatal(err)
	}
	var job Scope
	if err := json.Unmarshal(stored, &job); err != nil {
		t.Fatal(err)
	}
	job = job.Job(Executor{Type: "worker", ID: "mailer", Attempt: 2}, "evt_1")
	event := FromContext(NewContext(t.Context(), job)).Apply(Event{Action: "x", Actor: &Actor{Type: "system"}})
	if event.Actor.Type != "system" || event.Tenant.ID != "azure-hotels" || event.Executor.Attempt != 2 {
		t.Errorf("got %+v", event)
	}
	if want := (Context{OperationID: "op_1", RequestID: "req_1", ParentEventID: "evt_1"}); event.Context != want {
		t.Errorf("got %+v, want %+v", event.Context, want)
	}
	if empty := FromContext(t.Context()); !reflect.DeepEqual(empty, Scope{}) {
		t.Errorf("got %+v", empty)
	}
}
