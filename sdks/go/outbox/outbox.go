// Package outbox stores events in PostgreSQL, in the same transaction as the change they describe, and delivers them
// to Logbird afterwards. An event then exists if and only if its change was committed, and an outage of Logbird loses
// nothing.
//
// It works with any database/sql driver for PostgreSQL 13 or later.
package outbox

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	logbird "github.com/joodlab/logbird/sdks/go"
)

const (
	leaseMargin     = 30 * time.Second
	maxRequestBytes = 5 << 20
)

// ErrConflict says that the id of an event is already used by an event with other content.
var ErrConflict = errors.New("outbox: event id is already used with different content")

// Config configures an [Outbox].
type Config struct {
	// Table defaults to "logbird_outbox" and may include a schema.
	Table string
	// Client delivers the events. A process that only stores events can leave it nil.
	Client *logbird.Client
	// Redaction applies before an event is stored, so the table never holds what it removes. Nil means the default rules.
	Redaction *logbird.Redaction
	// Source and Executor are added to events that have none.
	Source   string
	Executor *logbird.Executor
	// BatchSize is the number of events in a request, 1 to 1000. Defaults to 100.
	BatchSize int
}

// Outbox is safe for concurrent use, also by several processes on one table.
type Outbox struct {
	db     *sql.DB
	table  string
	config Config
}

// New checks the configuration. It does not touch the database.
func New(db *sql.DB, config Config) (*Outbox, error) {
	_, table, err := parseTable(config.Table)
	if err != nil {
		return nil, err
	}
	if err := config.Redaction.Validate(); err != nil {
		return nil, err
	}
	if config.BatchSize == 0 {
		config.BatchSize = 100
	}
	if config.BatchSize < 1 || config.BatchSize > 1000 {
		return nil, errors.New("outbox: BatchSize must be from 1 to 1000")
	}
	return &Outbox{db: db, table: table, config: config}, nil
}

type querier interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

// Enqueue stores events in your open transaction and returns their ids. When it returns an error, roll back: a change
// must not be committed without its event.
//
// The scope in ctx fills in what an event leaves out. Each change that states no Commit gets the state "committed" and
// the id of this transaction, which pg_xact_status looks up. That is true whenever the event can be read, because the
// event is a row of the same transaction. So pass only changes that tx made, and state Commit yourself on any other.
func (o *Outbox) Enqueue(ctx context.Context, tx *sql.Tx, events ...logbird.Event) ([]string, error) {
	var commit *logbird.Commit
	events = slices.Clone(events)
	for index := range events {
		changes := slices.Clone(events[index].Changes)
		for at := range changes {
			if changes[at].Commit != nil {
				continue
			}
			if commit == nil {
				commit = &logbird.Commit{State: logbird.Committed}
				if err := tx.QueryRowContext(ctx, "SELECT pg_current_xact_id()::text").Scan(&commit.ID); err != nil {
					return nil, fmt.Errorf("outbox: read the transaction id: %w", err)
				}
			}
			changes[at].Commit = commit
		}
		events[index].Changes = changes
	}
	return o.insert(ctx, tx, events)
}

// EnqueueStandalone stores events that belong to no change, such as a refused request, and returns their ids.
func (o *Outbox) EnqueueStandalone(ctx context.Context, events ...logbird.Event) ([]string, error) {
	return o.insert(ctx, o.db, events)
}

func (o *Outbox) insert(ctx context.Context, db querier, events []logbird.Event) ([]string, error) {
	type row struct {
		ID   string `json:"id"`
		Body string `json:"body"`
	}
	scope := logbird.FromContext(ctx)
	if scope.Executor == nil {
		scope.Executor = o.config.Executor
	}
	ids := make([]string, 0, len(events))
	rows := make([]row, 0, len(events))
	bodies := make(map[string]string, len(events))
	for _, event := range events {
		event = scope.Apply(event)
		if event.Source == "" {
			event.Source = o.config.Source
		}
		prepared, err := logbird.Prepare(event, o.config.Redaction)
		if err != nil {
			return nil, err
		}
		ids = append(ids, prepared.ID)
		if body, repeated := bodies[prepared.ID]; !repeated {
			bodies[prepared.ID] = prepared.Body
			rows = append(rows, row{prepared.ID, prepared.Body})
		} else if body != prepared.Body {
			return nil, fmt.Errorf("%w: %q", ErrConflict, prepared.ID)
		}
	}
	if len(rows) == 0 {
		return ids, nil
	}
	input, err := json.Marshal(rows)
	if err != nil {
		return nil, fmt.Errorf("outbox: %w", err)
	}
	stored, err := query(ctx, db, scanString, `INSERT INTO `+o.table+` (id, body)
		SELECT id, body FROM json_to_recordset($1::text::json) AS e(id text, body text)
		ON CONFLICT (id) DO NOTHING RETURNING id`, string(input))
	if err != nil {
		return nil, fmt.Errorf("outbox: store: %w", err)
	}
	if len(stored) == len(rows) {
		return ids, nil
	}
	// The same event again is a no-op. Anything else must not be lost silently.
	known, err := query(ctx, db, scanString, `SELECT o.id FROM `+o.table+` o
		JOIN json_to_recordset($1::text::json) AS e(id text, body text) ON o.id = e.id AND o.body = e.body`, string(input))
	if err != nil {
		return nil, fmt.Errorf("outbox: compare: %w", err)
	}
	for _, row := range rows {
		if !slices.Contains(known, row.ID) {
			return nil, fmt.Errorf("%w: %q", ErrConflict, row.ID)
		}
	}
	return ids, nil
}

// Summary counts what one [Outbox.Drain] did.
type Summary struct {
	Requests, Delivered, Rejected int
	// Unsettled counts answers that left an event pending. An event tried twice counts twice.
	Unsettled int
	// Failure is why the last request left events pending. They are due again later. Nil when none did.
	Failure *logbird.Error
}

type claimed struct {
	seq      int64
	attempts int
	event    logbird.Prepared
}

// Drain sends the due events until none is left, a request settles nothing, or ctx ends. Call it from a loop: it
// returns an error only when the database fails or ctx ended, and reports a failed delivery in the summary.
//
// A request in progress is finished after ctx ends, for at most the client's timeout, so that its receipts are kept.
func (o *Outbox) Drain(ctx context.Context) (Summary, error) {
	var summary Summary
	client := o.config.Client
	if client == nil {
		return summary, errors.New("outbox: Config.Client is required to drain")
	}
	for limit := o.config.BatchSize; ; {
		if err := ctx.Err(); err != nil {
			return summary, err
		}
		token := logbird.NewID()
		batch, err := o.claim(ctx, token, limit, client.Timeout()+leaseMargin)
		if err != nil {
			return summary, fmt.Errorf("outbox: claim: %w", err)
		}
		if len(batch) == 0 {
			return summary, nil
		}
		events := make([]logbird.Prepared, len(batch))
		for index := range batch {
			events[index] = batch[index].event
		}
		finish := context.WithoutCancel(ctx)
		attempt := client.Deliver(finish, events)
		// A proxy can allow less than Logbird does. Find a size it accepts instead of repeating the refused one.
		tooLarge := attempt.Err != nil && attempt.Err.Status == 413 && len(batch) > 1
		if err := o.settle(finish, token, batch, attempt, tooLarge); err != nil {
			return summary, fmt.Errorf("outbox: settle: %w", err)
		}
		unsettled := 0
		for _, result := range attempt.Results {
			switch result.State {
			case logbird.Delivered:
				summary.Delivered++
			case logbird.Rejected:
				summary.Rejected++
			default:
				unsettled++
			}
		}
		summary.Requests++
		summary.Unsettled += unsettled
		if attempt.Err != nil {
			summary.Failure = attempt.Err
		}
		if tooLarge {
			limit = (len(batch) + 1) / 2
		} else if unsettled == len(batch) {
			return summary, nil
		}
	}
}

// claim leases the due events that fit in one request. SKIP LOCKED keeps concurrent drains apart. An event that was
// part of three requests, the last one refused with a status its own content can cause, takes a whole request:
// otherwise one such event would hold back every event sent with it.
func (o *Outbox) claim(ctx context.Context, token string, limit int, lease time.Duration) ([]claimed, error) {
	batch, err := query(ctx, o.db, func(rows *sql.Rows) (row claimed, err error) {
		err = rows.Scan(&row.seq, &row.event.ID, &row.event.Body, &row.attempts)
		return row, err
	}, `WITH due AS (
			SELECT seq, available_at,
				CASE WHEN attempts >= 3 AND last_status IN (400, 403, 422, 500) THEN $4::text::int ELSE octet_length(body) + 1 END AS bytes
			FROM `+o.table+`
			WHERE state = 'pending' AND available_at <= now() ORDER BY available_at, seq LIMIT $1::text::int FOR UPDATE SKIP LOCKED
		), sized AS (
			SELECT seq, sum(bytes) OVER (ORDER BY available_at, seq) AS total FROM due
		)
		UPDATE `+o.table+` o SET lease_token = $2::text, available_at = now() + $3::text::int * interval '1 millisecond',
			attempts = attempts + 1, last_attempt_at = now()
		FROM sized WHERE o.seq = sized.seq AND sized.total <= $4::text::int
		RETURNING o.seq, o.id, o.body, o.attempts`,
		strconv.Itoa(limit), token, strconv.FormatInt(lease.Milliseconds(), 10), strconv.Itoa(maxRequestBytes-len(`{"events":[]}`)))
	return batch, err
}

func (o *Outbox) settle(ctx context.Context, token string, batch []claimed, attempt logbird.Attempt, retryNow bool) error {
	type row struct {
		Seq      int64   `json:"seq"`
		State    string  `json:"state"`
		Error    string  `json:"error,omitempty"`
		Status   int     `json:"status,omitempty"`
		Reject   string  `json:"reject,omitempty"`
		Warnings string  `json:"warnings,omitempty"`
		Delay    float64 `json:"delay,omitempty"`
	}
	rows := make([]row, len(batch))
	for index, result := range attempt.Results {
		rows[index] = row{Seq: batch[index].seq, State: "pending"}
		switch result.State {
		case logbird.Delivered:
			rows[index].State, rows[index].Warnings = "delivered", strings.Join(result.Warnings, ",")
		case logbird.Rejected:
			rows[index].State, rows[index].Reject = "rejected", result.RejectCode
		default:
			rows[index].Error, rows[index].Status = attempt.Err.Code, attempt.Err.Status
			if attempt.Err.ServerCode != "" {
				rows[index].Error = attempt.Err.ServerCode
			}
			if !retryNow {
				rows[index].Delay = float64(logbird.Backoff(batch[index].attempts, attempt.RetryAfter).Milliseconds())
			}
		}
	}
	input, err := json.Marshal(rows)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, leaseMargin)
	defer cancel()
	// A receipt is a fact even when the lease expired first. Any other result counts only while the lease is ours.
	_, err = o.db.ExecContext(ctx, `UPDATE `+o.table+` o SET state = r.state, lease_token = NULL, last_error = r.error, last_status = r.status,
			reject_code = r.reject, warnings = r.warnings, settled_at = CASE WHEN r.state <> 'pending' THEN now() END,
			available_at = now() + coalesce(r.delay, 0) * interval '1 millisecond'
		FROM json_to_recordset($1::text::json)
			AS r(seq bigint, state text, error text, status int, reject text, warnings text, delay int)
		WHERE o.seq = r.seq AND ((o.state = 'pending' AND o.lease_token = $2::text) OR (r.state = 'delivered' AND o.state <> 'delivered'))`,
		string(input), token)
	return err
}

// Stats is the state of the backlog. Alert on OldestPending and on Rejected.
type Stats struct {
	// Pending counts the events that Logbird has not confirmed.
	Pending int
	// OldestPending is the age of the oldest of them, or 0.
	OldestPending time.Duration
	// Rejected counts the events that Logbird refused and that nobody corrected or dismissed.
	Rejected int
}

// Stats reads the backlog. Treat an error as unknown, never as healthy.
func (o *Outbox) Stats(ctx context.Context) (Stats, error) {
	var stats Stats
	var seconds float64
	err := o.db.QueryRowContext(ctx, `SELECT count(*) FILTER (WHERE state = 'pending'),
			coalesce(extract(epoch FROM clock_timestamp() - min(created_at) FILTER (WHERE state = 'pending')), 0)::float8,
			count(*) FILTER (WHERE state = 'rejected')
		FROM `+o.table+` WHERE state = 'pending' OR (state = 'rejected' AND resolved_at IS NULL)`).
		Scan(&stats.Pending, &seconds, &stats.Rejected)
	if err != nil {
		return Stats{}, fmt.Errorf("outbox: stats: %w", err)
	}
	stats.OldestPending = time.Duration(seconds * float64(time.Second))
	return stats, nil
}

func scanString(rows *sql.Rows) (value string, err error) {
	err = rows.Scan(&value)
	return value, err
}

func query[Row any](ctx context.Context, db querier, scan func(*sql.Rows) (Row, error), text string, args ...any) ([]Row, error) {
	rows, err := db.QueryContext(ctx, text, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []Row
	for rows.Next() {
		row, err := scan(rows)
		if err != nil {
			return nil, err
		}
		result = append(result, row)
	}
	return result, rows.Err()
}
