package main

import (
	"encoding/json"
	"errors"
	"os"
	"slices"
	"testing"
	"time"

	logbird "github.com/joodlab/logbird/sdks/go"
)

// TestLive runs the application against a real Logbird. It writes fictional events to the project of the keys, so use a
// disposable local one.
func TestLive(t *testing.T) {
	settings := config{endpoint: os.Getenv("LOGBIRD_TEST_ENDPOINT"), ingestKey: os.Getenv("LOGBIRD_TEST_INGEST_KEY"), readKey: os.Getenv("LOGBIRD_TEST_READ_KEY"), sendMail: demoMail}
	if settings.endpoint == "" {
		t.Skip("set LOGBIRD_TEST_ENDPOINT, LOGBIRD_TEST_INGEST_KEY and LOGBIRD_TEST_READ_KEY")
	}
	f := openTestHotel(t, settings)
	started := time.Now().Truncate(time.Millisecond) // Leaves out the events of an earlier run.

	for _, request := range []struct {
		token, id string
		status    int
	}{{"demo-lina", "bkg_101", 200}, {"demo-lina", "bkg_101", 200}, {"demo-omar", "bkg_101", 404}, {"demo-omar", "bkg_201", 200}} {
		if status, body := f.confirmed(request.token, request.id, "Recovering from surgery"); status != request.status {
			t.Errorf("%+v: %d %s", request, status, body)
		}
	}
	f.runJobs()
	summary, err := f.outbox.Drain(t.Context())
	if err != nil || summary.Failure != nil || summary.Delivered != 7 || summary.Rejected != 0 {
		t.Fatalf("got %+v, %v", summary, err)
	}

	history := func(token, id string, want ...string) {
		t.Helper()
		var actions []string
		for deadline := time.Now().Add(15 * time.Second); ; time.Sleep(200 * time.Millisecond) {
			status, body := f.request(t.Context(), "GET", "/bookings/"+id+"/history", token, "")
			var page struct{ History []historyEntry }
			if err := json.Unmarshal([]byte(body), &page); err != nil || status != 200 {
				t.Fatalf("%d %s", status, body)
			}
			actions = nil
			for _, entry := range page.History {
				if entry.At.Before(started) {
					continue
				}
				actions = append(actions, entry.Action+" "+entry.Outcome)
				for _, change := range entry.Changes {
					if change.Commit == nil || change.Commit.State != logbird.Committed || change.Record == nil || change.Record.ID != id {
						t.Errorf("got %+v", change)
					}
				}
			}
			slices.Sort(actions)
			if slices.Equal(actions, want) || time.Now().After(deadline) {
				break
			}
		}
		if !slices.Equal(actions, want) {
			t.Errorf("%s sees %v, want %v", token, actions, want)
		}
	}
	whole := []string{"booking.confirmation_failed failure", "booking.confirmation_sent success", "booking.confirmed success"}
	history("demo-lina", "bkg_101", whole...)
	history("demo-omar", "bkg_101", "booking.confirm_refused denied") // Only this tenant's own attempt.
	history("demo-omar", "bkg_201", whole...)
	history("demo-lina", "bkg_201")
	history("demo-lina", "bkg_102")

	// The answers of a real server to a repeated, a changed and an invalid event in one request.
	client, err := logbird.NewClient(logbird.Config{Endpoint: settings.endpoint, IngestKey: settings.ingestKey})
	if err != nil {
		t.Fatal(err)
	}
	first := logbird.Event{ID: "go-live-" + logbird.NewID(), Action: "hotel.checked", OccurredAt: time.Now(), Tenant: &logbird.Tenant{ID: "azure-hotels"}}
	changed := first
	changed.Description = "Other content"
	if _, err := client.Send(t.Context(), first); err != nil {
		t.Fatal(err)
	}
	var batch []logbird.Prepared
	for _, event := range []logbird.Event{first, changed, {Action: "hotel.checked"}} {
		prepared, err := logbird.Prepare(event, nil)
		if err != nil {
			t.Fatal(err)
		}
		batch = append(batch, prepared)
	}
	invalid := "go-live-" + logbird.NewID()
	batch = append(batch, logbird.Prepared{ID: invalid, Body: `{"id":"` + invalid + `","action":5}`})
	results, err := client.SendPrepared(t.Context(), batch)
	if !errors.Is(err, logbird.ErrRejected) || errors.Is(err, logbird.ErrUnsettled) {
		t.Errorf("got %v", err)
	}
	var states []string
	for _, result := range results {
		states = append(states, result.State.String()+" "+result.RejectCode)
	}
	if want := []string{"delivered ", "rejected duplicate_id_conflict", "delivered ", "rejected invalid_event"}; !slices.Equal(states, want) {
		t.Errorf("got %q, want %q", states, want)
	}

	// Pages keep their time window, and a read key cannot send.
	page, err := f.reader.Record(t.Context(), logbird.RecordQuery{TenantID: "azure-hotels", Type: "booking", ID: "bkg_101", From: started, Limit: 2})
	if err != nil || len(page.Events) != 2 || page.NextCursor == "" || page.Total != 3 {
		t.Fatalf("got %+v, %v", page, err)
	}
	rest, err := f.reader.Record(t.Context(), logbird.RecordQuery{TenantID: "azure-hotels", Type: "booking", ID: "bkg_101", From: page.Range.From, To: page.Range.To, Limit: 2, Cursor: page.NextCursor})
	if err != nil || len(rest.Events) != 1 || rest.NextCursor != "" || slices.ContainsFunc(page.Events, func(event logbird.StoredEvent) bool { return event.ID == rest.Events[0].ID }) {
		t.Errorf("got %+v, %v", rest, err)
	}
	reading, err := logbird.NewClient(logbird.Config{Endpoint: settings.endpoint, IngestKey: settings.readKey})
	if err != nil {
		t.Fatal(err)
	}
	var failure *logbird.Error
	if _, err := reading.Send(t.Context(), first); !errors.Is(err, logbird.ErrUnsettled) || !errors.As(err, &failure) || (failure.Status != 401 && failure.Status != 403) {
		t.Errorf("got %v", err)
	}
}
