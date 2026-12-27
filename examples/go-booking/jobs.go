package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"sync"
	"time"

	logbird "github.com/joodlab/logbird/sdks/go"
)

const (
	maxMailAttempts = 5
	// mailLease is how long a crashed worker keeps a job. It must be longer than mailTimeout.
	mailLease   = time.Minute
	mailTimeout = 20 * time.Second
)

// mailer sends a confirmation. A provider that knows the key must not send the same mail twice.
type mailer func(ctx context.Context, key, to string, attempt int) error

// mailError has a code that is safe to record. The text of an error can hold the guest's address.
type mailError struct{ code string }

func (e *mailError) Error() string { return "mail: " + e.code }

// demoMail is a fictional provider that never answers the first attempt, so the demo shows a retry.
func demoMail(_ context.Context, key, _ string, attempt int) error {
	if attempt == 1 {
		return &mailError{"timeout"}
	}
	slog.Info("mail sent", "key", key)
	return nil
}

type mailJob struct {
	id, tenantID, bookingID, eventID string
	scope                            logbird.Scope
	attempt                          int
}

// runMailJob makes one attempt at one due job. It returns false when none is due.
func (h *hotel) runMailJob(ctx context.Context) (bool, error) {
	var job mailJob
	var scope []byte
	// Taking a job also moves it past the lease, so that another worker repeats it if this one stops here.
	err := h.db.QueryRowContext(ctx, `UPDATE mail_job SET attempts = attempts + 1, available_at = now() + $1::int * interval '1 second'
		WHERE id = (SELECT id FROM mail_job WHERE available_at <= now() AND attempts < $2 ORDER BY available_at LIMIT 1 FOR UPDATE SKIP LOCKED)
		RETURNING id, tenant_id, booking_id, event_id, scope, attempts`, int(mailLease.Seconds()), maxMailAttempts).
		Scan(&job.id, &job.tenantID, &job.bookingID, &job.eventID, &scope, &job.attempt)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if err := json.Unmarshal(scope, &job.scope); err != nil {
		return true, err
	}
	// Every attempt belongs to the operation of the request and to the event that caused the job.
	executor := logbird.Executor{Type: "worker", ID: "mailer", JobID: job.id, Attempt: job.attempt}
	ctx = logbird.NewContext(ctx, job.scope.Job(executor, job.eventID))

	var to string
	if err := h.db.QueryRowContext(ctx, `SELECT guest_email FROM booking WHERE tenant_id = $1 AND id = $2`, job.tenantID, job.bookingID).Scan(&to); err != nil {
		return true, err
	}
	mailCtx, cancel := context.WithTimeout(ctx, mailTimeout)
	defer cancel()
	sendErr := h.sendMail(mailCtx, job.id, to, job.attempt)
	// The attempt has happened. Record it even when the application is stopping.
	finish, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	if sendErr != nil {
		return true, h.mailFailed(finish, job, sendErr)
	}
	return true, h.mailSent(finish, job)
}

func (h *hotel) mailFailed(ctx context.Context, job mailJob, cause error) error {
	code := "unknown"
	if known, ok := errors.AsType[*mailError](cause); ok {
		code = known.code
	}
	return h.inTransaction(ctx, func(tx *sql.Tx) error {
		_, err := h.outbox.Enqueue(ctx, tx, logbird.Event{
			Action:   "booking.confirmation_failed",
			Outcome:  "failure",
			Targets:  []logbird.Target{{Type: "booking", ID: job.bookingID}},
			Metadata: map[string]any{"error": code, "lastAttempt": job.attempt == maxMailAttempts},
		})
		if err != nil {
			return err
		}
		delay := h.retryDelay << (job.attempt - 1)
		_, err = tx.ExecContext(ctx, `UPDATE mail_job SET available_at = now() + $3::int * interval '1 millisecond' WHERE id = $1 AND attempts = $2`,
			job.id, job.attempt, delay.Milliseconds())
		return err
	})
}

// mailSent notes the mail. A crash before this commits sends it again with the same key. It never records a mail that
// was not sent.
func (h *hotel) mailSent(ctx context.Context, job mailJob) error {
	return h.inTransaction(ctx, func(tx *sql.Tx) error {
		before, err := lockBooking(ctx, tx, job.tenantID, job.bookingID)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM mail_job WHERE id = $1`, job.id); err != nil || before.Notified {
			return err
		}
		after, err := scanBooking(tx.QueryRowContext(ctx, `UPDATE booking SET notified_at = now(), revision = revision + 1
			WHERE tenant_id = $1 AND id = $2 RETURNING `+bookingColumns, job.tenantID, job.bookingID))
		if err != nil {
			return err
		}
		_, err = h.outbox.Enqueue(ctx, tx, logbird.Event{
			Action:  "booking.confirmation_sent",
			Targets: []logbird.Target{{Type: "booking", ID: job.bookingID}},
			Changes: bookingChanges(before, after),
		})
		return err
	})
}

// deliver sends what is in the outbox. An outage only makes the backlog grow, so watch its age.
func (h *hotel) deliver(ctx context.Context) (bool, error) {
	summary, err := h.outbox.Drain(ctx)
	if err != nil || summary.Failure == nil {
		return false, err
	}
	stats, err := h.outbox.Stats(ctx)
	if err != nil {
		return false, err
	}
	slog.Warn("Logbird did not confirm every event", "failure", summary.Failure, "pending", stats.Pending,
		"oldest", stats.OldestPending.Round(time.Second), "rejected", stats.Rejected)
	return false, nil
}

// runWorkers delivers events and sends mail until ctx ends. Several processes can run it at once.
func (h *hotel) runWorkers(ctx context.Context) {
	var workers sync.WaitGroup
	for name, work := range map[string]func(context.Context) (more bool, err error){"outbox": h.deliver, "mail": h.runMailJob} {
		workers.Go(func() {
			for ctx.Err() == nil {
				more, err := work(ctx)
				if err != nil && ctx.Err() == nil {
					slog.Error("worker", "name", name, "error", err)
				}
				if more && err == nil {
					continue
				}
				select {
				case <-ctx.Done():
				case <-time.After(time.Second):
				}
			}
		})
	}
	workers.Wait()
}
