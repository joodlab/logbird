package logbird

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/rand/v2"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Version is sent to Logbird as the version of this SDK.
const Version = "0.7.0"

const (
	defaultTimeout = 30 * time.Second
	maxBackoff     = 5 * time.Minute
	maxReceipt     = 4 << 20
)

// Config configures a [Client].
type Config struct {
	// Endpoint is the base URL of Logbird, such as "https://audit.example.com".
	Endpoint string
	// IngestKey is a key that may only send events. Keep it on the server.
	IngestKey string
	// Redaction applies to [Client.Send]. Nil means the default rules.
	Redaction *Redaction
	// Timeout bounds one request. Defaults to 30 seconds.
	Timeout time.Duration
	// Attempts is how often [Client.Send] tries at most. Defaults to 5.
	Attempts int
	// HTTPClient defaults to [http.DefaultClient]. Redirects are never followed: they would take the key elsewhere.
	HTTPClient *http.Client
}

// Client sends events to Logbird. It is safe for concurrent use. It has no queue in memory: an event that must survive
// a crash or an outage belongs in the outbox package.
type Client struct {
	config Config
	url    string
	http   *http.Client
}

// NewClient checks the configuration. It makes no request.
func NewClient(config Config) (*Client, error) {
	base, err := parseEndpoint(config.Endpoint)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(config.IngestKey) == "" {
		return nil, &Error{Code: "config_invalid", detail: "IngestKey is required"}
	}
	if err := config.Redaction.Validate(); err != nil {
		return nil, err
	}
	if config.Timeout < 0 || config.Attempts < 0 {
		return nil, &Error{Code: "config_invalid", detail: "Timeout and Attempts must not be negative"}
	}
	if config.Timeout == 0 {
		config.Timeout = defaultTimeout
	}
	if config.Attempts == 0 {
		config.Attempts = 5
	}
	return &Client{config: config, url: base + "/v1/events", http: withoutRedirects(config.HTTPClient)}, nil
}

// Timeout is how long one request may take.
func (c *Client) Timeout() time.Duration { return c.config.Timeout }

func parseEndpoint(endpoint string) (string, error) {
	parsed, err := url.Parse(endpoint)
	if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.Host == "" || parsed.User != nil ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		// The cause is left out: it would quote the endpoint, which can hold a password.
		return "", &Error{Code: "config_invalid", detail: "Endpoint must be an http or https URL without user, query or fragment"}
	}
	return strings.TrimRight(endpoint, "/"), nil
}

func withoutRedirects(client *http.Client) *http.Client {
	if client == nil {
		client = http.DefaultClient
	}
	own := *client
	own.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &own
}

// State is what an answer from Logbird established about one event.
type State int

const (
	// Unsettled means that no answer named the event. It may or may not be stored.
	Unsettled State = iota
	// Delivered means that Logbird confirmed the event.
	Delivered
	// Rejected means that Logbird refused the event for good.
	Rejected
)

func (s State) String() string {
	switch s {
	case Delivered:
		return "delivered"
	case Rejected:
		return "rejected"
	default:
		return "unsettled"
	}
}

// Result is what is known about one event.
type Result struct {
	Prepared
	State State
	// Warnings are codes such as "targets_truncated" for a delivered event that Logbird adjusted.
	Warnings []string
	// RejectCode says why the event was rejected, such as "duplicate_id_conflict". It is "unknown" for a code that
	// this version does not know.
	RejectCode string
}

// Attempt is the outcome of one request.
type Attempt struct {
	// Results has one entry per event, in the order given.
	Results []Result
	// Err says why at least one event is unsettled. Nil when every event is delivered or rejected.
	Err *Error
	// RetryAfter is how long Logbird asked to wait, or 0.
	RetryAfter time.Duration
}

// Send prepares the events and sends them until each one is settled, at most Config.Attempts times or until ctx ends.
// Only events without an answer are sent again.
//
// The error is nil only when Logbird confirmed every event. Otherwise test it with errors.Is against [ErrRejected] and
// [ErrUnsettled]; it can be both. The results say which event is which. They are nil when an event could not be
// prepared, and then nothing was sent.
func (c *Client) Send(ctx context.Context, events ...Event) ([]Result, error) {
	prepared := make([]Prepared, len(events))
	for index, event := range events {
		var err error
		if prepared[index], err = Prepare(event, c.config.Redaction); err != nil {
			return nil, fmt.Errorf("event %d: %w", index, err)
		}
	}
	return c.SendPrepared(ctx, prepared)
}

// SendPrepared is [Client.Send] for events that were prepared before, such as unsettled ones.
func (c *Client) SendPrepared(ctx context.Context, events []Prepared) ([]Result, error) {
	results := make([]Result, len(events))
	open := make([]int, len(events))
	for index, event := range events {
		results[index].Prepared = event
		open[index] = index
	}
	var failure error
	for attempt := 1; len(open) > 0; attempt++ {
		var wait time.Duration
		var stop bool
		var unsettled []int
		for rest := open; len(rest) > 0; {
			batch := rest[:batchLength(events, rest)]
			rest = rest[len(batch):]
			sent := make([]Prepared, len(batch))
			for position, index := range batch {
				sent[position] = events[index]
			}
			answer := c.Deliver(ctx, sent)
			for position, index := range batch {
				results[index] = answer.Results[position]
				if results[index].State == Unsettled {
					unsettled = append(unsettled, index)
				}
			}
			if answer.Err != nil {
				failure = answer.Err
				wait = max(wait, answer.RetryAfter)
				if stop = !retryable(answer.Err); stop {
					unsettled = append(unsettled, rest...)
					break
				}
			}
		}
		open = unsettled
		if len(open) == 0 || stop || attempt >= c.config.Attempts {
			break
		}
		if err := sleep(ctx, Backoff(attempt, wait)); err != nil {
			failure = errors.Join(failure, err)
			break
		}
	}
	rejected := 0
	for _, result := range results {
		if result.State == Rejected {
			rejected++
		}
	}
	var err error
	if rejected > 0 {
		err = fmt.Errorf("%w: %d of %d", ErrRejected, rejected, len(events))
	}
	if len(open) > 0 {
		err = errors.Join(err, fmt.Errorf("%w: %d of %d: %w", ErrUnsettled, len(open), len(events), failure))
	}
	return results, err
}

// batchLength is how many of the events fit in one request.
func batchLength(events []Prepared, indices []int) int {
	size := len(`{"events":[]}`)
	for count, index := range indices {
		size += len(events[index].Body) + 1
		if count > 0 && (count == maxBatch || size > maxRequestBytes) {
			return count
		}
	}
	return len(indices)
}

func retryable(err *Error) bool {
	switch {
	case errors.Is(err, context.Canceled):
		return false
	case err.Code == "ingest_http_error":
		return err.Status >= 500 || err.Status == http.StatusTooManyRequests || err.Status == http.StatusRequestTimeout
	default:
		return err.Code != "ingest_redirect"
	}
}

// Backoff is how long to wait after a failed attempt: a second, doubled each time up to five minutes, plus up to a
// quarter of that at random. A wait that Logbird asked for replaces the doubling.
func Backoff(attempt int, retryAfter time.Duration) time.Duration {
	wait := retryAfter
	if wait <= 0 {
		wait = time.Second << min(max(attempt-1, 0), 20)
	}
	wait = min(wait, maxBackoff)
	return wait + rand.N(wait/4+1)
}

// sleep returns at once when ctx would end first.
func sleep(ctx context.Context, wait time.Duration) error {
	if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) < wait {
		return context.DeadlineExceeded
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// Deliver sends the events in one request, once. It is the building block for a durable queue such as the outbox
// package: use [Client.Send] unless you keep the events yourself. The limits are 1000 events and 5 MiB.
func (c *Client) Deliver(ctx context.Context, events []Prepared) Attempt {
	ctx, cancel := context.WithTimeout(ctx, c.config.Timeout)
	defer cancel()
	results := make([]Result, len(events))
	for index, event := range events {
		results[index].Prepared = event
	}
	attempt := Attempt{Results: results}
	attempt.Err = c.deliver(ctx, &attempt)
	return attempt
}

func (c *Client) deliver(ctx context.Context, attempt *Attempt) *Error {
	var body strings.Builder
	body.WriteString(`{"events":[`)
	for index, event := range attempt.Results {
		if index > 0 {
			body.WriteByte(',')
		}
		body.WriteString(event.Body)
	}
	body.WriteString(`]}`)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url, strings.NewReader(body.String()))
	if err != nil {
		return &Error{Code: "ingest_request_failed", cause: err}
	}
	request.Header.Set("Authorization", "Bearer "+c.config.IngestKey)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Logbird-SDK", "go/"+Version)
	request.Header.Set("Logbird-Retry", "subset")
	response, err := c.http.Do(request)
	if err != nil {
		return requestError("ingest", err)
	}
	defer response.Body.Close()
	status := response.StatusCode
	attempt.RetryAfter = retryAfter(response.Header)
	partial := status == http.StatusServiceUnavailable
	switch {
	case status >= 300 && status < 400:
		return &Error{Code: "ingest_redirect", Status: status}
	case !partial && (status < 200 || status > 299):
		return &Error{Code: "ingest_http_error", Status: status}
	}
	var failure *Error
	answer, err := readBody(response.Body, maxReceipt)
	if err != nil {
		failure = requestError("ingest", err)
		failure.Status = status
		return failure
	}
	failure = &Error{Code: "ingest_unacknowledged", Status: status}
	if partial {
		failure.Code = "ingest_http_error"
		var pending struct {
			Error struct {
				Code    string          `json:"code"`
				Details json.RawMessage `json:"details"`
			} `json:"error"`
		}
		if json.Unmarshal(answer, &pending) != nil || (pending.Error.Code != "ingest_pending" && pending.Error.Code != "ingest_unavailable") {
			return failure
		}
		failure.ServerCode = pending.Error.Code
		answer = pending.Error.Details
	}
	acknowledge(answer, attempt.Results, partial)
	for _, result := range attempt.Results {
		if result.State == Unsettled {
			return failure
		}
	}
	return nil
}

var errTooLarge = errors.New("the answer is too large")

func readBody(body io.Reader, limit int64) ([]byte, error) {
	content, err := io.ReadAll(io.LimitReader(body, limit+1))
	if err == nil && int64(len(content)) > limit {
		err = errTooLarge
	}
	return content, err
}

func requestError(operation string, err error) *Error {
	code := operation + "_request_failed"
	var timeout interface{ Timeout() bool }
	if errors.As(err, &timeout) && timeout.Timeout() {
		code = operation + "_timeout"
	}
	return &Error{Code: code, cause: err}
}

func retryAfter(header http.Header) time.Duration {
	seconds, err := strconv.ParseFloat(strings.TrimSpace(header.Get("Retry-After")), 64)
	if err != nil || math.IsNaN(seconds) || seconds < 0 {
		return 0
	}
	return time.Duration(min(seconds, maxBackoff.Seconds()) * float64(time.Second))
}
