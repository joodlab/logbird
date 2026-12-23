package logbird

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const maxPage = 64 << 20

// ReaderConfig configures a [Reader].
type ReaderConfig struct {
	// Endpoint is the base URL of Logbird.
	Endpoint string
	// ReadKey can read every tenant of the project. Keep it on the server.
	ReadKey string
	// Timeout bounds one request. Defaults to 30 seconds.
	Timeout time.Duration
	// HTTPClient defaults to [http.DefaultClient]. Redirects are never followed.
	HTTPClient *http.Client
}

// Reader reads history for your server, which decides who may see it. It is safe for concurrent use.
type Reader struct {
	config ReaderConfig
	url    string
	http   *http.Client
}

// NewReader checks the configuration. It makes no request.
func NewReader(config ReaderConfig) (*Reader, error) {
	base, err := parseEndpoint(config.Endpoint)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(config.ReadKey) == "" {
		return nil, &Error{Code: "config_invalid", detail: "ReadKey is required"}
	}
	if config.Timeout <= 0 {
		config.Timeout = defaultTimeout
	}
	return &Reader{config: config, url: base + "/v1/events", http: withoutRedirects(config.HTTPClient)}, nil
}

// RecordQuery asks for the history of one record of one tenant.
type RecordQuery struct {
	// TenantID is required. Take it from the verified session.
	TenantID string
	// Type and ID name the record, as in [Target]. Both are required.
	Type, ID string
	// From is required: without it Logbird would search one day only. Included.
	From time.Time
	// To defaults to now. Not included.
	To time.Time
	// Limit is the size of a page, 1 to 200. Defaults to 50.
	Limit int
	// Cursor is Page.NextCursor of the page before. Also pass that page's Range as From and To.
	Cursor string
	// OldestFirst turns the order around.
	OldestFirst bool
}

// Page is a part of a history, newest first unless asked otherwise.
type Page struct {
	Events []StoredEvent `json:"data"`
	// NextCursor is empty on the last page.
	NextCursor string `json:"nextCursor"`
	// Total stops counting at 10,001, and then TotalExact is false.
	Total      int  `json:"total"`
	TotalExact bool `json:"totalExact"`
	// Range is the time window that was read.
	Range struct {
		From time.Time `json:"from"`
		To   time.Time `json:"to"`
	} `json:"range"`
}

// StoredEvent is an event as Logbird returns it. Text that was not sent is empty.
type StoredEvent struct {
	ID          string         `json:"id"`
	Timestamp   time.Time      `json:"timestamp"`
	ReceivedAt  time.Time      `json:"receivedAt"`
	Action      string         `json:"action"`
	Outcome     string         `json:"outcome"`
	Severity    string         `json:"severity"`
	Description string         `json:"description"`
	Actor       *Actor         `json:"actor"`
	Executor    *Executor      `json:"executor"`
	Tenant      *Tenant        `json:"tenant"`
	Source      string         `json:"source"`
	Targets     []Target       `json:"targets"`
	Changes     []StoredChange `json:"changes"`
	Context     Context        `json:"context"`
	// Attributes holds the metadata and other fields by path, as text.
	Attributes map[string]string `json:"attributes"`
}

// StoredChange is a [Change] as Logbird returns it, with the values as text.
type StoredChange struct {
	Field  string `json:"field"`
	Before string `json:"before"`
	After  string `json:"after"`
	// BeforeKind and AfterKind tell "absent", "null", "string", "number", "boolean" and "json" apart.
	BeforeKind string  `json:"beforeKind,omitempty"`
	AfterKind  string  `json:"afterKind,omitempty"`
	Record     *Record `json:"record,omitempty"`
	Commit     *Commit `json:"commit,omitempty"`
}

// Record returns a page of the history of one record. It never reads more than one tenant: a query without a tenant,
// type, id or start is refused, and so is an answer with an event of another tenant.
func (r *Reader) Record(ctx context.Context, query RecordQuery) (Page, error) {
	for _, required := range []struct{ name, value string }{{"TenantID", query.TenantID}, {"Type", query.Type}, {"ID", query.ID}} {
		if strings.TrimSpace(required.value) == "" {
			return Page{}, &Error{Code: "query_invalid", detail: required.name + " is required"}
		}
	}
	if query.From.IsZero() {
		return Page{}, &Error{Code: "query_invalid", detail: "From is required"}
	}
	if query.Limit < 0 || query.Limit > 200 {
		return Page{}, &Error{Code: "query_invalid", detail: "Limit must be from 1 to 200"}
	}
	parameters := url.Values{"q": {recordTerm(query.Type, query.ID) + " AND tenant:" + quote(query.TenantID)}}
	parameters.Set("from", timestamp(query.From))
	if !query.To.IsZero() {
		parameters.Set("to", timestamp(query.To))
	}
	if query.Limit > 0 {
		parameters.Set("limit", strconv.Itoa(query.Limit))
	}
	if query.Cursor != "" {
		parameters.Set("cursor", query.Cursor)
	}
	if query.OldestFirst {
		parameters.Set("order", "asc")
	}

	ctx, cancel := context.WithTimeout(ctx, r.config.Timeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, r.url+"?"+parameters.Encode(), nil)
	if err != nil {
		return Page{}, &Error{Code: "read_request_failed", cause: err}
	}
	request.Header.Set("Authorization", "Bearer "+r.config.ReadKey)
	response, err := r.http.Do(request)
	if err != nil {
		return Page{}, requestError("read", err)
	}
	defer response.Body.Close()
	switch status := response.StatusCode; {
	case status >= 300 && status < 400:
		return Page{}, &Error{Code: "read_redirect", Status: status}
	case status != http.StatusOK:
		return Page{}, &Error{Code: "read_http_error", Status: status}
	}
	content, err := readBody(response.Body, maxPage)
	if err != nil {
		return Page{}, requestError("read", err)
	}
	page := Page{TotalExact: true}
	if err := json.Unmarshal(content, &page); err != nil || page.Events == nil {
		return Page{}, &Error{Code: "read_invalid_response", Status: response.StatusCode, cause: err}
	}
	for _, event := range page.Events {
		if event.Tenant == nil || event.Tenant.ID != query.TenantID {
			return Page{}, &Error{Code: "read_invalid_response", Status: response.StatusCode, detail: "an event belongs to another tenant"}
		}
	}
	return page, nil
}

func timestamp(at time.Time) string { return at.UTC().Format("2006-01-02T15:04:05.000Z") }

var (
	pairEscaper  = strings.NewReplacer(`\`, `\\`, `:`, `\:`)
	quoteEscaper = strings.NewReplacer(`"`, `\"`, `\`, `\\`, `*`, `\*`, "\r", `\r`)
)

func recordTerm(recordType, id string) string {
	return "record:" + quote(pairEscaper.Replace(recordType)+":"+id)
}

func quote(value string) string { return `"` + quoteEscaper.Replace(value) + `"` }
