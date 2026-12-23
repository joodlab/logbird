// Package integration tests the outbox against a real PostgreSQL with two drivers. It is a module of its own, so that
// the SDK has no dependencies.
package integration

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"

	_ "github.com/jackc/pgx/v5/stdlib"
	logbird "github.com/joodlab/logbird/sdks/go"
	"github.com/joodlab/logbird/sdks/go/outbox"
	_ "github.com/lib/pq"
)

// fakeLogbird answers each request with answer, or accepts everything.
type fakeLogbird struct {
	mu     sync.Mutex
	bodies []string
	ids    [][]string
	answer func(request int, ids []string) (status int, body string)
}

func receipt(ids ...string) (int, string) {
	body, _ := json.Marshal(map[string]any{"accepted": len(ids), "ids": ids, "rejected": []any{}, "warnings": []any{}})
	return http.StatusAccepted, string(body)
}

func (f *fakeLogbird) RoundTrip(request *http.Request) (*http.Response, error) {
	content, err := io.ReadAll(request.Body)
	if err != nil {
		return nil, err
	}
	var body struct{ Events []struct{ ID string } }
	if err := json.Unmarshal(content, &body); err != nil {
		return nil, err
	}
	var ids []string
	for _, event := range body.Events {
		ids = append(ids, event.ID)
	}
	f.mu.Lock()
	f.bodies, f.ids = append(f.bodies, string(content)), append(f.ids, ids)
	number := len(f.ids)
	f.mu.Unlock()
	status, text := receipt(ids...)
	if f.answer != nil {
		status, text = f.answer(number, ids)
	}
	return &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(text))}, nil
}

type fixture struct {
	*testing.T
	db      *sql.DB
	table   string
	logbird *fakeLogbird
	outbox  *outbox.Outbox
}

// run calls the test once per driver, each time with a new schema that is dropped afterwards.
func run(t *testing.T, test func(t *fixture)) {
	source := os.Getenv("LOGBIRD_TEST_DATABASE_URL")
	if source == "" {
		t.Skip("set LOGBIRD_TEST_DATABASE_URL to a local development database")
	}
	address, err := url.Parse(source)
	if err != nil || (address.Hostname() != "127.0.0.1" && address.Hostname() != "localhost") {
		t.Fatal("LOGBIRD_TEST_DATABASE_URL must be a local database")
	}
	for _, driver := range []string{"postgres", "pgx"} {
		t.Run(driver, func(t *testing.T) {
			db, err := sql.Open(driver, source)
			if err != nil {
				t.Fatal(err)
			}
			db.SetMaxOpenConns(4)
			t.Cleanup(func() { db.Close() })
			schema := "go_outbox_test_" + strings.ReplaceAll(logbird.NewID(), "-", "")
			f := &fixture{T: t, db: db, table: schema + ".logbird_outbox", logbird: &fakeLogbird{}}
			statement, err := outbox.SchemaSQL(f.table)
			if err != nil {
				t.Fatal(err)
			}
			f.exec("CREATE SCHEMA " + schema)
			t.Cleanup(func() {
				if _, err := db.ExecContext(context.Background(), "DROP SCHEMA "+schema+" CASCADE"); err != nil {
					t.Error(err)
				}
			})
			f.exec(statement)
			f.outbox = f.open(outbox.Config{Source: "hotel", Executor: &logbird.Executor{Type: "api", ID: "booking-api"}})
			test(f)
		})
	}
}

func (f *fixture) open(config outbox.Config) *outbox.Outbox {
	f.Helper()
	client, err := logbird.NewClient(logbird.Config{Endpoint: "https://logbird.example.test", IngestKey: "fictional", HTTPClient: &http.Client{Transport: f.logbird}})
	if err != nil {
		f.Fatal(err)
	}
	config.Table, config.Client = f.table, client
	opened, err := outbox.New(f.db, config)
	if err != nil {
		f.Fatal(err)
	}
	return opened
}

func (f *fixture) exec(statement string, args ...any) {
	f.Helper()
	if _, err := f.db.ExecContext(f.Context(), statement, args...); err != nil {
		f.Fatal(err)
	}
}

func (f *fixture) store(events ...logbird.Event) {
	f.Helper()
	if _, err := f.outbox.EnqueueStandalone(f.Context(), events...); err != nil {
		f.Fatal(err)
	}
}

func (f *fixture) drain() outbox.Summary {
	f.Helper()
	summary, err := f.outbox.Drain(f.Context())
	if err != nil {
		f.Fatal(err)
	}
	return summary
}

// column reads one column of every row, in the order stored.
func (f *fixture) column(expression string) (values []string) {
	f.Helper()
	rows, err := f.db.QueryContext(f.Context(), "SELECT coalesce(("+expression+")::text, '-') FROM "+f.table+" ORDER BY seq")
	if err != nil {
		f.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var value string
		if err := rows.Scan(&value); err != nil {
			f.Fatal(err)
		}
		values = append(values, value)
	}
	if err := rows.Err(); err != nil {
		f.Fatal(err)
	}
	return values
}

func (f *fixture) expect(expression string, want ...string) {
	f.Helper()
	if got := f.column(expression); !slices.Equal(got, want) {
		f.Errorf("%s: got %v, want %v", expression, got, want)
	}
}

func named(ids ...string) (events []logbird.Event) {
	for _, id := range ids {
		events = append(events, logbird.Event{ID: id, Action: "booking.confirmed"})
	}
	return events
}

func TestTransaction(t *testing.T) {
	run(t, func(t *fixture) {
		scope := logbird.Scope{Actor: &logbird.Actor{Type: "user", ID: "usr_lina"}, Tenant: &logbird.Tenant{ID: "azure-hotels"}}
		ctx := logbird.NewContext(t.Context(), scope)
		stated := &logbird.Commit{State: logbird.CommitUnknown}
		changes := []logbird.Change{
			{Field: "status", Before: "held", After: "confirmed"},
			{Field: "accessToken", After: "fictional-secret"},
			{Field: "remote", After: "x", Commit: stated},
		}
		for _, id := range []string{"rolled_back", "committed"} {
			tx, err := t.db.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			event := logbird.Event{ID: id, Action: "booking.confirmed", Changes: changes}
			ids, err := t.outbox.Enqueue(ctx, tx, event)
			if err != nil || !slices.Equal(ids, []string{id}) {
				t.Fatal(ids, err)
			}
			if id == "committed" {
				err = tx.Commit()
			} else {
				err = tx.Rollback()
			}
			if err != nil {
				t.Fatal(err)
			}
		}
		t.expect("id", "committed")
		if changes[0].Commit != nil {
			t.Error("the caller's event was changed")
		}
		const change = "body::json -> 'changes' -> "
		t.expect(change+"0 -> 'commit' ->> 'state'", "committed")
		t.expect("pg_xact_status(("+change+"0 -> 'commit' ->> 'id')::xid8)", "committed")
		t.expect("xmin::text = "+change+"0 -> 'commit' ->> 'id'", "true")
		t.expect(change+"1 ->> 'after'", "[redacted]")
		t.expect(change+"2 ->> 'commit'", `{"state":"unknown"}`)
		t.expect("strpos(body, 'fictional-secret')", "0")
		t.expect("body::json ->> 'source'", "hotel")
		t.expect("body::json -> 'tenant' ->> 'id'", "azure-hotels")
		t.expect("body::json -> 'executor' ->> 'id'", "booking-api")
	})
}

func TestSameEventAgain(t *testing.T) {
	run(t, func(t *fixture) {
		event := logbird.Event{ID: "evt_1", Action: "booking.confirmed", Metadata: map[string]any{"n": 1}}
		prepared, err := logbird.Prepare(event, nil)
		if err != nil {
			t.Fatal(err)
		}
		var body struct{ OccurredAt string }
		if err := json.Unmarshal([]byte(prepared.Body), &body); err != nil {
			t.Fatal(err)
		}
		if err := event.OccurredAt.UnmarshalText([]byte(body.OccurredAt)); err != nil {
			t.Fatal(err)
		}
		t.store(event, event)
		t.store(event)
		t.store()
		t.expect("id", "evt_1")
		other := event
		other.Metadata = map[string]any{"n": 2}
		for _, events := range [][]logbird.Event{{other}, {{ID: "evt_2", Action: "x"}, other}} {
			tx, err := t.db.BeginTx(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := t.outbox.Enqueue(t.Context(), tx, events...); !errors.Is(err, outbox.ErrConflict) {
				t.Errorf("got %v", err)
			}
			if err := tx.Rollback(); err != nil {
				t.Error(err)
			}
		}
		if _, err := t.outbox.EnqueueStandalone(t.Context(), logbird.Event{ID: "evt_3", Action: "x"}, logbird.Event{ID: "evt_3", Action: "y"}); !errors.Is(err, outbox.ErrConflict) {
			t.Errorf("got %v", err)
		}
		t.expect("id", "evt_1")
	})
}

func TestPartialReceiptThenRetry(t *testing.T) {
	run(t, func(t *fixture) {
		t.logbird.answer = func(request int, ids []string) (int, string) {
			if request > 1 {
				return receipt(ids...)
			}
			return http.StatusServiceUnavailable, `{"error":{"code":"ingest_pending","details":{"accepted":1,"ids":["a"],"warnings":[{"index":0,"reason":"x"}],
				"rejected":[{"index":1,"reason":"x","code":"duplicate_id_conflict"}],"indices":[2],"eventIds":["c"]}}}`
		}
		const note = "\x00 <&> \u2028 '\\ 🛎"
		events := named("a", "b", "c")
		events[2].Metadata = map[string]any{"note": note}
		t.store(events...)
		summary := t.drain()
		if summary.Requests != 1 || summary.Delivered != 1 || summary.Rejected != 1 || summary.Unsettled != 1 || summary.Failure.ServerCode != "ingest_pending" {
			t.Errorf("got %+v", summary)
		}
		t.expect("state", "delivered", "rejected", "pending")
		t.expect("warnings", "adjusted", "-", "-")
		t.expect("reject_code", "-", "duplicate_id_conflict", "-")
		t.expect("last_error", "-", "-", "ingest_pending")
		t.expect("last_status", "-", "-", "503")
		t.expect("lease_token", "-", "-", "-")
		t.expect("available_at > now()", "false", "false", "true")
		stats, err := t.outbox.Stats(t.Context())
		if err != nil || stats.Pending != 1 || stats.Rejected != 1 || stats.OldestPending <= 0 {
			t.Errorf("got %+v, %v", stats, err)
		}
		if summary := t.drain(); summary.Requests != 0 {
			t.Error("retried before it was due")
		}
		stored := t.column("body")[2]
		t.exec("UPDATE " + t.table + " SET available_at = now()")
		if summary := t.drain(); summary.Delivered != 1 || summary.Failure != nil {
			t.Errorf("got %+v", summary)
		}
		if t.logbird.bodies[1] != `{"events":[`+stored+`]}` || !strings.Contains(t.logbird.bodies[0], stored) {
			t.Error("the retry did not send the same bytes")
		}
		var event logbird.Event
		if err := json.Unmarshal([]byte(stored), &event); err != nil || event.Metadata["note"] != note {
			t.Errorf("stored %s", stored)
		}
		t.expect("attempts", "1", "1", "2")
		t.expect("last_error", "-", "-", "-")
	})
}

func TestOutageStopsTheDrain(t *testing.T) {
	run(t, func(t *fixture) {
		t.logbird.answer = func(int, []string) (int, string) { return http.StatusBadGateway, "<html>" }
		t.outbox = t.open(outbox.Config{BatchSize: 1})
		t.store(named("a", "b")...)
		if summary := t.drain(); summary.Requests != 1 || summary.Unsettled != 1 || summary.Failure.Status != 502 {
			t.Errorf("got %+v", summary)
		}
		t.expect("state || attempts", "pending1", "pending0")
	})
}

func TestConcurrentDrains(t *testing.T) {
	run(t, func(t *fixture) {
		var events []logbird.Event
		for index := range 60 {
			events = append(events, named(fmt.Sprintf("evt_%02d", index))...)
		}
		t.store(events...)
		small := t.open(outbox.Config{BatchSize: 7})
		var wait sync.WaitGroup
		for range 3 {
			wait.Go(func() {
				if _, err := small.Drain(t.Context()); err != nil {
					t.Error(err)
				}
			})
		}
		wait.Wait()
		t.expect("state || attempts", slices.Repeat([]string{"delivered1"}, 60)...)
		sent := slices.Sorted(slices.Values(slices.Concat(t.logbird.ids...)))
		if len(sent) != 60 || len(slices.Compact(sent)) != 60 {
			t.Errorf("sent %d events", len(sent))
		}
	})
}

// TestLease covers a drain that lost its lease while its request was in progress, as after a long pause.
func TestLease(t *testing.T) {
	run(t, func(t *fixture) {
		confirmed := true
		t.logbird.answer = func(_ int, ids []string) (int, string) {
			t.exec("UPDATE " + t.table + " SET lease_token = 'another drain' WHERE state = 'pending'")
			if confirmed {
				return receipt(ids...)
			}
			return http.StatusBadGateway, ""
		}
		t.store(named("a")...)
		t.drain()
		t.expect("state", "delivered") // A receipt is a fact.
		confirmed = false
		t.store(named("b")...)
		t.drain()
		t.expect("state || coalesce(lease_token, '')", "delivered", "pendinganother drain")
		if summary := t.drain(); summary.Requests != 0 {
			t.Error("a leased event was sent")
		}
		confirmed = true
		t.exec("UPDATE " + t.table + " SET available_at = now() - interval '1 second' WHERE id = 'b'")
		if summary := t.drain(); summary.Delivered != 1 {
			t.Error("an event of a crashed drain was not sent again")
		}
	})
}

func TestTooLargeAndRefusedBatches(t *testing.T) {
	run(t, func(t *fixture) {
		t.logbird.answer = func(_ int, ids []string) (int, string) {
			if len(ids) > 2 {
				return http.StatusRequestEntityTooLarge, ""
			}
			return receipt(ids...)
		}
		t.store(named("a", "b", "c", "d", "e")...)
		if summary := t.drain(); summary.Delivered != 5 {
			t.Errorf("got %+v", summary)
		}
		if want := [][]string{{"a", "b", "c", "d", "e"}, {"a", "b", "c"}, {"d", "e"}, {"a", "b"}, {"c"}}; !reflect.DeepEqual(t.logbird.ids, want) {
			t.Errorf("sent %v", t.logbird.ids)
		}

		t.logbird.ids = nil
		t.logbird.answer = func(_ int, ids []string) (int, string) {
			if slices.Contains(ids, "bad") {
				return http.StatusBadRequest, ""
			}
			return receipt(ids...)
		}
		t.store(named("bad", "f", "g")...)
		t.exec("UPDATE " + t.table + " SET attempts = 3, last_status = 400 WHERE id = 'bad'")
		t.drain()
		t.exec("UPDATE " + t.table + " SET available_at = now() + interval '1 hour' WHERE id = 'bad'")
		t.drain()
		if want := [][]string{{"bad"}, {"f", "g"}}; !reflect.DeepEqual(t.logbird.ids, want) {
			t.Errorf("sent %v, want %v", t.logbird.ids, want)
		}
	})
}

func TestStopKeepsReceipts(t *testing.T) {
	run(t, func(t *fixture) {
		ctx, stop := context.WithCancel(t.Context())
		t.logbird.answer = func(_ int, ids []string) (int, string) {
			stop()
			return receipt(ids...)
		}
		t.outbox = t.open(outbox.Config{BatchSize: 1})
		t.store(named("a", "b")...)
		summary, err := t.outbox.Drain(ctx)
		if !errors.Is(err, context.Canceled) || summary.Delivered != 1 {
			t.Errorf("got %+v, %v", summary, err)
		}
		t.expect("state || attempts", "delivered1", "pending0")
	})
}

func TestDatabaseFailure(t *testing.T) {
	run(t, func(t *fixture) {
		t.store(named("a")...)
		t.exec("ALTER TABLE " + t.table + " RENAME TO moved")
		if _, err := t.outbox.Drain(t.Context()); err == nil {
			t.Error("Drain reported success")
		}
		if _, err := t.outbox.Stats(t.Context()); err == nil {
			t.Error("Stats reported a healthy backlog")
		}
		if _, err := t.outbox.EnqueueStandalone(t.Context(), named("b")...); err == nil {
			t.Error("EnqueueStandalone reported success")
		}
	})
}
