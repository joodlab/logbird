package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	logbird "github.com/joodlab/logbird/sdks/go"
)

// fakeLogbird keeps what it receives, and answers every read with history.
type fakeLogbird struct {
	mu       sync.Mutex
	events   []logbird.Event
	raw      string
	down     bool
	searches []url.Values
	history  string
}

func (f *fakeLogbird) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.down {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	if r.Method == http.MethodGet {
		f.searches = append(f.searches, r.URL.Query())
		fmt.Fprint(w, f.history)
		return
	}
	var body struct{ Events []json.RawMessage }
	_ = json.NewDecoder(r.Body).Decode(&body)
	ids := []string{}
	for _, raw := range body.Events {
		var event logbird.Event
		_ = json.Unmarshal(raw, &event)
		f.events, f.raw, ids = append(f.events, event), f.raw+string(raw), append(ids, event.ID)
	}
	w.WriteHeader(http.StatusAccepted)
	_ = json.NewEncoder(w).Encode(map[string]any{"accepted": len(ids), "ids": ids, "rejected": []any{}, "warnings": []any{}})
}

type fixture struct {
	*testing.T
	*hotel
	api     http.Handler
	logbird *fakeLogbird
}

// openTestHotel opens the application in a new schema, which is dropped afterwards.
func openTestHotel(t *testing.T, settings config) *fixture {
	t.Helper()
	settings.databaseURL = os.Getenv("LOGBIRD_TEST_DATABASE_URL")
	if settings.databaseURL == "" {
		t.Skip("set LOGBIRD_TEST_DATABASE_URL to a local development database")
	}
	if address, err := url.Parse(settings.databaseURL); err != nil || (address.Hostname() != "127.0.0.1" && address.Hostname() != "localhost") {
		t.Fatal("LOGBIRD_TEST_DATABASE_URL must be a local database")
	}
	f := &fixture{T: t, logbird: &fakeLogbird{}}
	if settings.endpoint == "" {
		server := httptest.NewServer(f.logbird)
		t.Cleanup(server.Close)
		settings.endpoint, settings.ingestKey, settings.readKey = server.URL, "fictional", "fictional"
	}
	if settings.sendMail == nil {
		settings.sendMail = func(context.Context, string, string, int) error { return nil }
	}
	settings.schema = "go_hotel_test_" + strings.ReplaceAll(logbird.NewID(), "-", "")
	opened, err := openHotel(settings)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := opened.db.ExecContext(context.Background(), "DROP SCHEMA IF EXISTS "+settings.schema+" CASCADE"); err != nil {
			t.Error(err)
		}
		opened.db.Close()
	})
	for range 2 { // The second start finds everything in place.
		if err := opened.setup(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	f.hotel, f.api = opened, opened.handler()
	f.retryDelay = 0
	return f
}

func (f *fixture) request(ctx context.Context, method, path, token, body string) (int, string) {
	request := httptest.NewRequestWithContext(ctx, method, path, strings.NewReader(body))
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("X-Tenant", "cedar-inn")
	response := httptest.NewRecorder()
	f.api.ServeHTTP(response, request)
	return response.Code, strings.TrimSpace(response.Body.String())
}

func (f *fixture) confirmed(token, id, note string) (int, string) {
	body, _ := json.Marshal(map[string]string{"guestNote": note})
	return f.request(f.Context(), "POST", "/bookings/"+id+"/confirm", token, string(body))
}

// events returns everything Logbird has received about a booking once nothing is left to send.
func (f *fixture) events(id string) []logbird.Event {
	f.Helper()
	if _, err := f.outbox.Drain(f.Context()); err != nil {
		f.Fatal(err)
	}
	return slices.DeleteFunc(slices.Clone(f.logbird.events), func(event logbird.Event) bool { return event.Targets[0].ID != id })
}

func (f *fixture) value(query string) (value string) {
	f.Helper()
	if err := f.db.QueryRowContext(f.Context(), "SELECT ("+query+")::text").Scan(&value); err != nil {
		f.Fatal(err)
	}
	return value
}

func (f *fixture) exec(statement string) {
	f.Helper()
	if _, err := f.db.ExecContext(f.Context(), statement); err != nil {
		f.Fatal(err)
	}
}

func (f *fixture) runJobs() {
	f.Helper()
	for {
		if more, err := f.runMailJob(f.Context()); err != nil {
			f.Fatal(err)
		} else if !more {
			return
		}
	}
}

func TestSimultaneousRequestsRecordOneChange(t *testing.T) {
	f := openTestHotel(t, config{})
	var group sync.WaitGroup
	answers := make([]string, 4)
	for index := range answers {
		group.Go(func() { _, answers[index] = f.confirmed("demo-lina", "bkg_101", "Recovering from surgery") })
	}
	group.Wait()
	slices.Sort(answers)
	const repeated = `{"changed":false,"id":"bkg_101","status":"confirmed"}`
	if want := []string{repeated, repeated, repeated, `{"changed":true,"id":"bkg_101","status":"confirmed"}`}; !slices.Equal(answers, want) {
		t.Errorf("got %v", answers)
	}
	events := f.events("bkg_101")
	if len(events) != 1 || len(events[0].Changes) != 2 {
		t.Fatalf("got %+v", events)
	}
	event := events[0]
	if event.Action != "booking.confirmed" || event.Actor.ID != "usr_lina" || event.Tenant.ID != "azure-hotels" || event.Executor.ID != "booking-api" || event.Context.RequestID == "" {
		t.Errorf("got %+v", event)
	}
	for index, want := range []logbird.Change{{Field: "status", Before: "held", After: "confirmed"}, {Field: "guestNote", Before: "[redacted]", After: "[redacted]"}} {
		got := event.Changes[index]
		if got.Field != want.Field || got.Before != want.Before || got.After != want.After || *got.Record != (logbird.Record{Type: "booking", ID: "bkg_101", Version: "2"}) {
			t.Errorf("got %+v", got)
		}
		if got.Commit.State != logbird.Committed || f.value("SELECT pg_xact_status('"+got.Commit.ID+"'::xid8)") != "committed" {
			t.Errorf("got commit %+v", got.Commit)
		}
	}
	if jobs := f.value("SELECT count(*) FROM mail_job"); jobs != "1" {
		t.Errorf("%s jobs", jobs)
	}
}

func TestAnotherTenantsBooking(t *testing.T) {
	f := openTestHotel(t, config{})
	if status, body := f.confirmed("demo-omar", "bkg_101", ""); status != 404 || body != `{"error":"not_found"}` {
		t.Errorf("got %d %s", status, body)
	}
	if held := f.value("SELECT status || revision FROM booking WHERE id = 'bkg_101'"); held != "held1" {
		t.Errorf("got %s", held)
	}
	if events := f.events("bkg_101"); len(events) != 1 || events[0].Outcome != "denied" || events[0].Tenant.ID != "cedar-inn" || events[0].Changes != nil {
		t.Errorf("got %+v", events)
	}
	for _, token := range []string{"", "demo-nobody"} {
		if status, _ := f.confirmed(token, "bkg_101", ""); status != 401 {
			t.Errorf("token %q: %d", token, status)
		}
	}
	for path, body := range map[string]string{"/bookings/%00/confirm": "", "/bookings/bkg_1x/confirm": "", "/bookings/bkg_101/confirm": `{"guestNote":"\u0000"}`} {
		if status, _ := f.request(t.Context(), "POST", path, "demo-lina", body); status != 404 && status != 400 {
			t.Errorf("%s: %d", path, status)
		}
	}
	if stored := f.value("SELECT count(*) FROM logbird_outbox"); stored != "1" {
		t.Errorf("%s events", stored)
	}
}

func TestRollback(t *testing.T) {
	f := openTestHotel(t, config{})
	unchanged := func(when string) {
		t.Helper()
		if got := f.value("SELECT (SELECT status || revision FROM booking WHERE id = 'bkg_102') || (SELECT count(*) FROM mail_job) || (SELECT count(*) FROM logbird_outbox)"); got != "held100" {
			t.Errorf("%s: %s", when, got)
		}
	}
	// The event is stored before the job, so the job's failure must take it back.
	f.exec("ALTER TABLE mail_job ADD CONSTRAINT refuse CHECK (false) NOT VALID")
	if status, _ := f.confirmed("demo-lina", "bkg_102", ""); status != 500 {
		t.Errorf("got %d", status)
	}
	unchanged("the job cannot be stored")
	f.exec("ALTER TABLE mail_job DROP CONSTRAINT refuse")

	f.exec("ALTER TABLE logbird_outbox ADD CONSTRAINT refuse CHECK (false) NOT VALID")
	if status, _ := f.confirmed("demo-lina", "bkg_102", ""); status != 500 {
		t.Errorf("got %d", status)
	}
	unchanged("the event cannot be stored")
	f.exec("ALTER TABLE logbird_outbox DROP CONSTRAINT refuse")

	// The caller leaves while the request waits for a row that another transaction holds.
	holder, err := f.db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lockBooking(t.Context(), holder, "azure-hotels", "bkg_102"); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
	defer cancel()
	if status, _ := f.request(ctx, "POST", "/bookings/bkg_102/confirm", "demo-lina", ""); status != 500 {
		t.Errorf("got %d", status)
	}
	if err := holder.Rollback(); err != nil {
		t.Fatal(err)
	}
	unchanged("the caller left")
	if status, _ := f.confirmed("demo-lina", "bkg_102", ""); status != 200 {
		t.Errorf("got %d", status)
	}
}

func TestJobRetriesBelongToTheRequest(t *testing.T) {
	var keys []string
	f := openTestHotel(t, config{sendMail: func(_ context.Context, key, to string, attempt int) error {
		keys = append(keys, key)
		switch attempt {
		case 1:
			return &mailError{"timeout"}
		case 2:
			return fmt.Errorf("no answer while writing to %s", to)
		}
		return nil
	}})
	f.confirmed("demo-omar", "bkg_201", "Allergic to nuts")
	f.runJobs()
	events := f.events("bkg_201")
	if len(events) != 4 || !slices.Equal(keys, slices.Repeat([]string{"confirmation-bkg_201"}, 3)) {
		t.Fatalf("got %+v with keys %v", events, keys)
	}
	request := events[0]
	for index, want := range []string{"booking.confirmation_failed timeout", "booking.confirmation_failed unknown", "booking.confirmation_sent <nil>"} {
		event := events[index+1]
		if got := fmt.Sprint(event.Action, " ", event.Metadata["error"]); got != want {
			t.Errorf("got %s, want %s", got, want)
		}
		if *event.Executor != (logbird.Executor{Type: "worker", ID: "mailer", JobID: "confirmation-bkg_201", Attempt: index + 1}) {
			t.Errorf("got %+v", event.Executor)
		}
		if event.Actor.ID != "usr_omar" || event.Tenant.ID != "cedar-inn" || event.Context.OperationID != request.Context.OperationID || event.Context.ParentEventID != request.ID {
			t.Errorf("attempt %d is not linked: %+v", index+1, event)
		}
	}
	sent := events[3].Changes
	if len(sent) != 1 || sent[0].Field != "notified" || sent[0].After != true || sent[0].Record.Version != "3" {
		t.Errorf("got %+v", sent)
	}
	for _, private := range []string{"nuts", "example.test"} {
		if strings.Contains(f.logbird.raw, private) || f.value("SELECT count(*) FROM logbird_outbox WHERE body LIKE '%"+private+"%'") != "0" {
			t.Errorf("%q was recorded", private)
		}
	}
}

func TestJobStopsAfterItsLastAttempt(t *testing.T) {
	f := openTestHotel(t, config{sendMail: func(context.Context, string, string, int) error { return &mailError{"refused"} }})
	f.confirmed("demo-lina", "bkg_101", "")
	f.runJobs()
	events := f.events("bkg_101")
	if len(events) != 1+maxMailAttempts || events[maxMailAttempts].Metadata["lastAttempt"] != true || events[1].Metadata["lastAttempt"] != false {
		t.Errorf("got %+v", events)
	}
	if left := f.value("SELECT attempts FROM mail_job"); left != "5" {
		t.Errorf("got %s", left)
	}
}

func TestWorkerThatStoppedAfterSending(t *testing.T) {
	f := openTestHotel(t, config{})
	f.confirmed("demo-lina", "bkg_101", "")
	f.exec("UPDATE mail_job SET attempts = 1, available_at = now() + interval '1 minute'") // Taken by a worker that is gone.
	f.runJobs()
	if f.value("SELECT count(*) FROM mail_job") != "1" {
		t.Error("the job was taken before its lease ended")
	}
	f.exec("UPDATE mail_job SET available_at = now()")
	f.runJobs()
	if events := f.events("bkg_101"); len(events) != 2 || events[1].Executor.Attempt != 2 {
		t.Errorf("got %+v", events)
	}
}

func TestOutageAndRestart(t *testing.T) {
	f := openTestHotel(t, config{})
	f.logbird.down = true
	if status, _ := f.confirmed("demo-lina", "bkg_101", ""); status != 200 {
		t.Errorf("an outage of Logbird stopped the hotel: %d", status)
	}
	if events := f.events("bkg_101"); len(events) != 0 {
		t.Error("the outage did not happen")
	}
	if stats, err := f.outbox.Stats(t.Context()); err != nil || stats.Pending != 1 || stats.OldestPending <= 0 {
		t.Errorf("got %+v, %v", stats, err)
	}
	f.logbird.down = false
	f.exec("UPDATE logbird_outbox SET available_at = now()")

	// serve runs the workers and stops them with its context.
	ctx, stop := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- f.serve(ctx, "127.0.0.1:0") }()
	for deadline := time.Now().Add(10 * time.Second); f.value("SELECT count(*) FROM logbird_outbox WHERE state = 'delivered'") != "2"; {
		if time.Now().After(deadline) {
			t.Fatal("the workers delivered nothing")
		}
		time.Sleep(20 * time.Millisecond)
	}
	stop()
	if err := <-done; err != nil {
		t.Error(err)
	}
}

func TestHistoryIsScopedByTheSession(t *testing.T) {
	f := openTestHotel(t, config{})
	f.logbird.history = `{"data":[{"id":"evt_1","timestamp":"2026-05-04T09:30:00.123Z","action":"booking.confirmed","outcome":"success",
		"actor":{"id":"usr_lina","name":"Lina Haddad","email":"lina@example.test"},"tenant":{"id":"azure-hotels"},"context":{"ip":"192.0.2.1"},
		"changes":[{"field":"status","before":"held","after":"confirmed"}]}],"nextCursor":"c 1","total":2,
		"range":{"from":"2026-05-01T00:00:00Z","to":"2026-05-05T00:00:00Z"}}`
	status, body := f.request(t.Context(), "GET", "/bookings/bkg_101/history?tenant=cedar-inn&q=*", "demo-lina", "")
	const want = `{"history":[{"at":"2026-05-04T09:30:00.123Z","action":"booking.confirmed","outcome":"success","actor":"Lina Haddad",` +
		`"changes":[{"field":"status","before":"held","after":"confirmed"}]}],"next":"?cursor=c+1\u0026from=2026-05-01T00%3A00%3A00Z\u0026to=2026-05-05T00%3A00%3A00Z"}`
	if status != 200 || body != want {
		t.Errorf("got %d %s", status, body)
	}
	if status, _ := f.request(t.Context(), "GET", "/bookings/bkg_101/history?cursor=c+1&from=2026-05-01T00%3A00%3A00Z&to=2026-05-05T00%3A00%3A00Z", "demo-lina", ""); status != 200 {
		t.Errorf("got %d", status)
	}
	for _, search := range f.logbird.searches {
		if q := search.Get("q"); q != `record:"booking:bkg_101" AND tenant:"azure-hotels"` {
			t.Errorf("searched %s", q)
		}
	}
	if next := f.logbird.searches[1]; next.Get("cursor") != "c 1" || next.Get("to") != "2026-05-05T00:00:00.000Z" {
		t.Errorf("searched %v", next)
	}
	if status, _ := f.request(t.Context(), "GET", "/bookings/bkg_101/history", "demo-omar", ""); status != 502 {
		t.Errorf("events of another tenant were passed on: %d", status)
	}
	f.logbird.down = true
	if status, body := f.request(t.Context(), "GET", "/bookings/bkg_101/history", "demo-lina", ""); status != 502 || strings.Contains(body, "history\":") {
		t.Errorf("an outage looks like an empty history: %d %s", status, body)
	}
}
