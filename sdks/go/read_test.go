package logbird

import (
	"errors"
	"net/http"
	"testing"
	"time"
)

func TestRecordHistory(t *testing.T) {
	var sent *http.Request
	answer := reply(200, `{"data":[{"id":"evt_1","timestamp":"2026-05-04T09:30:00.123Z","action":"x","tenant":{"id":"azure-hotels"},"source":null,
		"changes":[{"field":"status","before":"held","after":"confirmed"}]}],"nextCursor":null,"total":1,
		"range":{"from":"2026-05-01T00:00:00.000Z","to":"2026-05-05T00:00:00.000Z"},"tookMs":3}`)
	reader, err := NewReader(ReaderConfig{Endpoint: "https://a.example.test/", ReadKey: "fictional", HTTPClient: &http.Client{Transport: transport(
		func(request *http.Request) (*http.Response, error) {
			sent = request
			return answer, nil
		})}})
	if err != nil {
		t.Fatal(err)
	}
	from := time.Date(2026, 5, 1, 3, 0, 0, 0, time.FixedZone("", 3*3600))
	page, err := reader.Record(t.Context(), RecordQuery{TenantID: "azure-hotels", Type: `a:b\c`, ID: "x*\" OR *\r:1", From: from, Limit: 20, Cursor: "c", OldestFirst: true})
	if err != nil {
		t.Fatal(err)
	}
	if page.Total != 1 || !page.TotalExact || page.NextCursor != "" || page.Events[0].Changes[0].After != "confirmed" || page.Range.To.Day() != 5 {
		t.Errorf("got %+v", page)
	}
	// The value of formatRecordTerm() in packages/contracts/src/record-selector.ts for the same input.
	const q = `record:"a\\:b\\\\c:x\*\" OR \*\r:1" AND tenant:"azure-hotels"`
	query := sent.URL.Query()
	for name, want := range map[string]string{"q": q, "from": "2026-05-01T00:00:00.000Z", "limit": "20", "cursor": "c", "order": "asc", "to": ""} {
		if got := query.Get(name); got != want {
			t.Errorf("%s: got %q, want %q", name, got, want)
		}
	}
	if sent.URL.Path != "/v1/events" || sent.Header.Get("Authorization") != "Bearer fictional" {
		t.Errorf("sent %s", sent.URL)
	}
}

func TestRecordHistoryStaysInTheTenant(t *testing.T) {
	requests := 0
	body := `{"data":[{"id":"evt_1","timestamp":"2026-05-04T09:30:00Z","tenant":{"id":"cedar-inn"}}],"total":1}`
	reader, err := NewReader(ReaderConfig{Endpoint: "https://a.example.test", ReadKey: "fictional", HTTPClient: &http.Client{Transport: transport(
		func(*http.Request) (*http.Response, error) {
			requests++
			return reply(200, body), nil
		})}})
	if err != nil {
		t.Fatal(err)
	}
	from := time.Now().Add(-time.Hour)
	for _, query := range []RecordQuery{
		{Type: "booking", ID: "bkg_101", From: from}, {TenantID: "a", ID: "bkg_101", From: from},
		{TenantID: "a", Type: "booking", ID: " ", From: from}, {TenantID: "a", Type: "booking", ID: "bkg_101"},
		{TenantID: "a", Type: "booking", ID: "bkg_101", From: from, Limit: 201},
	} {
		var failure *Error
		if _, err := reader.Record(t.Context(), query); !errors.As(err, &failure) || failure.Code != "query_invalid" {
			t.Errorf("%+v: %v", query, err)
		}
	}
	if requests != 0 {
		t.Errorf("%d requests for invalid queries", requests)
	}
	page, err := reader.Record(t.Context(), RecordQuery{TenantID: "azure-hotels", Type: "booking", ID: "bkg_101", From: from})
	if err == nil || page.Events != nil {
		t.Errorf("an event of another tenant was returned: %+v", page)
	}
	body = `{"data":null}`
	if _, err := reader.Record(t.Context(), RecordQuery{TenantID: "azure-hotels", Type: "booking", ID: "bkg_101", From: from}); err == nil {
		t.Error("an answer without events was accepted")
	}
}
