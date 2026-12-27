package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"time"

	logbird "github.com/joodlab/logbird/sdks/go"
	"github.com/joodlab/logbird/sdks/go/outbox"
	_ "github.com/lib/pq"
)

type config struct {
	databaseURL string
	// schema is the PostgreSQL schema of this example.
	schema    string
	endpoint  string
	ingestKey string
	readKey   string
	sendMail  mailer
}

type hotel struct {
	db       *sql.DB
	schema   string
	outbox   *outbox.Outbox
	reader   *logbird.Reader
	sendMail mailer
	// retryDelay is the wait before attempt 2 of a job. It doubles after that.
	retryDelay time.Duration
}

var schemaName = regexp.MustCompile(`^[a-z_][a-z0-9_]{0,62}$`)

func openHotel(config config) (*hotel, error) {
	if !schemaName.MatchString(config.schema) {
		return nil, errors.New("DATABASE_SCHEMA must be a lowercase name")
	}
	address, err := url.Parse(config.databaseURL)
	if err != nil {
		return nil, errors.New("DATABASE_URL must be a postgres:// URL") // Without the cause, which quotes the password.
	}
	parameters := address.Query()
	parameters.Set("search_path", config.schema)
	address.RawQuery = parameters.Encode()
	client, err := logbird.NewClient(logbird.Config{Endpoint: config.endpoint, IngestKey: config.ingestKey})
	if err != nil {
		return nil, err
	}
	reader, err := logbird.NewReader(logbird.ReaderConfig{Endpoint: config.endpoint, ReadKey: config.readKey})
	if err != nil {
		return nil, err
	}
	db, err := sql.Open("postgres", address.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(10)
	events, err := outbox.New(db, outbox.Config{Client: client, Source: "hotel", Executor: &logbird.Executor{Type: "api", ID: "booking-api"}})
	if err != nil {
		return nil, err
	}
	return &hotel{db: db, schema: config.schema, outbox: events, reader: reader, sendMail: config.sendMail, retryDelay: time.Second}, nil
}

type booking struct {
	ID         string
	TenantID   string
	Room       string
	Status     string
	GuestEmail string
	GuestNote  string
	Notified   bool
	Revision   int
}

const bookingColumns = `id, tenant_id, room, status, guest_email, guest_note, notified_at IS NOT NULL, revision`

func scanBooking(row *sql.Row) (b booking, err error) {
	err = row.Scan(&b.ID, &b.TenantID, &b.Room, &b.Status, &b.GuestEmail, &b.GuestNote, &b.Notified, &b.Revision)
	return b, err
}

// bookingChanges is the only place that decides what a booking's history may show. A field that is not listed is not
// recorded, so a new column stays private until someone adds it here.
func bookingChanges(before, after booking) (changes []logbird.Change) {
	record := &logbird.Record{Type: "booking", ID: after.ID, Version: strconv.Itoa(after.Revision)}
	add := func(field string, changed bool, before, after any) {
		if changed {
			changes = append(changes, logbird.Change{Field: field, Before: before, After: after, Record: record})
		}
	}
	add("room", before.Room != after.Room, before.Room, after.Room)
	add("status", before.Status != after.Status, before.Status, after.Status)
	add("notified", before.Notified != after.Notified, before.Notified, after.Notified)
	// Says that the note changed, and nothing about what it said.
	add("guestNote", before.GuestNote != after.GuestNote, "[redacted]", "[redacted]")
	return changes
}

var errNotFound = errors.New("no such booking")

// inTransaction commits when run succeeds. Otherwise, and when ctx ends first, nothing of it remains.
func (h *hotel) inTransaction(ctx context.Context, run func(tx *sql.Tx) error) error {
	tx, err := h.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback() // Does nothing after a commit.
	if err := run(tx); err != nil {
		return err
	}
	return tx.Commit()
}

// lockBooking names the tenant in the query. An id alone is not permission.
func lockBooking(ctx context.Context, tx *sql.Tx, tenantID, id string) (booking, error) {
	found, err := scanBooking(tx.QueryRowContext(ctx, `SELECT `+bookingColumns+` FROM booking WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, tenantID, id))
	if errors.Is(err, sql.ErrNoRows) {
		return booking{}, errNotFound
	}
	return found, err
}

// confirm changes the booking, records it and queues the mail in one transaction: all three happen or none.
func (h *hotel) confirm(ctx context.Context, tenantID, id, guestNote string) (after booking, changed bool, err error) {
	err = h.inTransaction(ctx, func(tx *sql.Tx) error {
		before, err := lockBooking(ctx, tx, tenantID, id)
		if err != nil {
			return err
		}
		if before.Status == "confirmed" {
			after = before
			return nil // The caller retried after losing our answer. Nothing changes, so nothing is recorded.
		}
		after, err = scanBooking(tx.QueryRowContext(ctx, `UPDATE booking SET status = 'confirmed', guest_note = coalesce(nullif($3, ''), guest_note),
			revision = revision + 1 WHERE tenant_id = $1 AND id = $2 RETURNING `+bookingColumns, tenantID, id, guestNote))
		if err != nil {
			return err
		}
		ids, err := h.outbox.Enqueue(ctx, tx, logbird.Event{
			Action:  "booking.confirmed",
			Targets: []logbird.Target{{Type: "booking", ID: id}},
			Changes: bookingChanges(before, after),
		})
		if err != nil {
			return err
		}
		changed = true
		return queueMail(ctx, tx, after, ids[0])
	})
	if errors.Is(err, errNotFound) {
		// Also the answer for another tenant's booking. The event belongs to the caller's tenant.
		_, recordErr := h.outbox.EnqueueStandalone(ctx, logbird.Event{
			Action:   "booking.confirm_refused",
			Outcome:  "denied",
			Targets:  []logbird.Target{{Type: "booking", ID: id}},
			Metadata: map[string]any{"reason": "not_found"},
		})
		if recordErr != nil {
			err = recordErr
		}
	}
	if err != nil {
		return booking{}, false, err
	}
	return after, changed, nil
}

// setup creates the tables and four fictional bookings. A real application uses its own migrations.
func (h *hotel) setup(ctx context.Context) error {
	outboxTable, err := outbox.SchemaSQL("")
	if err != nil {
		return err
	}
	return h.inTransaction(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, h.schema); err != nil {
			return err
		}
		var ready bool
		if err := tx.QueryRowContext(ctx, `SELECT to_regclass($1) IS NOT NULL`, h.schema+".booking").Scan(&ready); err != nil || ready {
			return err
		}
		_, err := tx.ExecContext(ctx, fmt.Sprintf(`CREATE SCHEMA IF NOT EXISTS %s; %s
			CREATE TABLE booking (id text PRIMARY KEY, tenant_id text NOT NULL, room text NOT NULL, status text NOT NULL DEFAULT 'held',
				guest_email text NOT NULL, guest_note text NOT NULL DEFAULT '', notified_at timestamptz, revision integer NOT NULL DEFAULT 1);
			CREATE TABLE mail_job (id text PRIMARY KEY, tenant_id text NOT NULL, booking_id text NOT NULL REFERENCES booking,
				scope json NOT NULL, event_id text NOT NULL, attempts integer NOT NULL DEFAULT 0, available_at timestamptz NOT NULL DEFAULT now());
			INSERT INTO booking (id, tenant_id, room, guest_email) VALUES
				('bkg_101', 'azure-hotels', 'Sea view', 'mona@example.test'), ('bkg_102', 'azure-hotels', 'Garden', 'sami@example.test'),
				('bkg_201', 'cedar-inn', 'Loft', 'rana@example.test'), ('bkg_202', 'cedar-inn', 'Attic', 'karim@example.test')`,
			h.schema, outboxTable))
		return err
	})
}

// queueMail stores the job in the transaction of the change that needs it, with the scope of the request.
func queueMail(ctx context.Context, tx *sql.Tx, booking booking, eventID string) error {
	scope, err := json.Marshal(logbird.FromContext(ctx))
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO mail_job (id, tenant_id, booking_id, scope, event_id) VALUES ($1, $2, $3, $4, $5)`,
		"confirmation-"+booking.ID, booking.TenantID, booking.ID, string(scope), eventID)
	return err
}
