package logbird

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestPrepare(t *testing.T) {
	at := time.Date(2026, 5, 4, 12, 30, 0, 123456789, time.FixedZone("", 3*3600))
	var missing *string
	prepared, err := Prepare(Event{
		ID: " evt_1 ", Action: "guest.updated", OccurredAt: at,
		Changes: []Change{
			{Field: "note", Before: Null, After: "a <b> & c"},
			{Field: "vip", Before: false},
			{Field: "phone", Before: missing, After: 0},
			{Field: "password", Before: "old", After: "new", Record: &Record{Type: "guest", ID: "gst_1"}},
		},
		Metadata: map[string]any{"total": json.Number("12345678901234567890.10"), "apiKey": "fictional"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"action":"guest.updated","changes":[{"after":"a <b> & c","before":null,"field":"note"},{"before":false,"field":"vip"},` +
		`{"after":0,"before":null,"field":"phone"},` +
		`{"after":"[redacted]","before":"[redacted]","field":"password","record":{"id":"gst_1","type":"guest"}}],` +
		`"id":"evt_1","metadata":{"apiKey":"[redacted]","total":12345678901234567890.10},"occurredAt":"2026-05-04T09:30:00.123Z"}`
	if prepared.ID != "evt_1" || prepared.Body != want {
		t.Errorf("got  %s\nwant %s", prepared.Body, want)
	}
}

func TestPrepareRefuses(t *testing.T) {
	deep := any("x")
	for range maxDepth {
		deep = []any{deep}
	}
	for name, test := range map[string]struct {
		event Event
		code  string
	}{
		"no action":        {Event{Action: " "}, "event_invalid"},
		"NUL in the id":    {Event{ID: "a\x00b", Action: "a"}, "event_invalid"},
		"invalid UTF-8 id": {Event{ID: "a\xff", Action: "a"}, "event_invalid"},
		"long id":          {Event{ID: strings.Repeat("😀", 129), Action: "a"}, "event_invalid"},
		"no JSON":          {Event{Action: "a", Metadata: map[string]any{"f": func() {}}}, "event_invalid"},
		"too deep":         {Event{Action: "a", Metadata: map[string]any{"deep": deep}}, "event_invalid"},
		"too large":        {Event{Action: "a", Metadata: map[string]any{"note": strings.Repeat("é", maxEventBytes/2)}}, "event_too_large"},
	} {
		var failure *Error
		if _, err := Prepare(test.event, nil); !errors.As(err, &failure) || failure.Code != test.code {
			t.Errorf("%s: got %v, want %s", name, err, test.code)
		}
	}
	if _, err := Prepare(Event{ID: strings.Repeat("😀", 128), Action: "a"}, nil); err != nil {
		t.Errorf("an id of 256 UTF-16 units: %v", err)
	}
}

func TestNewID(t *testing.T) {
	before := NewID()
	if !regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(before) {
		t.Errorf("not a version 7 UUID: %s", before)
	}
	time.Sleep(2 * time.Millisecond)
	if after := NewID(); after <= before {
		t.Errorf("%s does not sort after %s", after, before)
	}
}
