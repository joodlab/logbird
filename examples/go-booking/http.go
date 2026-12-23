package main

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	logbird "github.com/joodlab/logbird/sdks/go"
	"github.com/joodlab/logbird/sdks/go/httpaudit"
)

// handler puts the parts in the order they need: the session first, then the audit scope that reads it.
func (h *hotel) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /bookings/{id}/confirm", h.confirmBooking)
	mux.HandleFunc("GET /bookings/{id}/history", h.bookingHistory)
	return authenticate(httpaudit.Middleware(httpaudit.Options{Identify: identify})(mux))
}

// bookingID is checked first: an id that cannot exist is neither looked up nor recorded.
var bookingID = regexp.MustCompile(`^bkg_[0-9]{1,18}$`)

func (h *hotel) confirmBooking(w http.ResponseWriter, r *http.Request) {
	if !bookingID.MatchString(r.PathValue("id")) {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	var input struct {
		GuestNote string `json:"guestNote"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&input); err != nil && !errors.Is(err, io.EOF) || strings.ContainsRune(input.GuestNote, 0) {
		writeError(w, http.StatusBadRequest, "invalid_body")
		return
	}
	booking, changed, err := h.confirm(r.Context(), currentSession(r.Context()).Tenant.ID, r.PathValue("id"), input.GuestNote)
	switch {
	case errors.Is(err, errNotFound):
		writeError(w, http.StatusNotFound, "not_found")
	case err != nil:
		slog.ErrorContext(r.Context(), "confirm", "error", err)
		writeError(w, http.StatusInternalServerError, "not_confirmed")
	default:
		writeJSON(w, http.StatusOK, map[string]any{"id": booking.ID, "status": booking.Status, "changed": changed})
	}
}

// historyEntry is what a hotel's staff may see of an event. Write it out: a stored event has more.
type historyEntry struct {
	At      time.Time              `json:"at"`
	Action  string                 `json:"action"`
	Outcome string                 `json:"outcome"`
	Actor   string                 `json:"actor,omitempty"`
	Changes []logbird.StoredChange `json:"changes"`
}

// bookingHistory reads Logbird with the server's key. The browser never gets a key and cannot choose a tenant.
func (h *hotel) bookingHistory(w http.ResponseWriter, r *http.Request) {
	if !bookingID.MatchString(r.PathValue("id")) {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	query := logbird.RecordQuery{TenantID: currentSession(r.Context()).Tenant.ID, Type: "booking", ID: r.PathValue("id"), From: time.Now().AddDate(0, 0, -30), Limit: 50}
	if page := r.URL.Query(); page.Has("cursor") {
		var fromErr, toErr error
		query.Cursor = page.Get("cursor")
		query.From, fromErr = time.Parse(time.RFC3339, page.Get("from"))
		query.To, toErr = time.Parse(time.RFC3339, page.Get("to"))
		if fromErr != nil || toErr != nil {
			writeError(w, http.StatusBadRequest, "invalid_page")
			return
		}
	}
	page, err := h.reader.Record(r.Context(), query)
	if err != nil {
		// An empty history would be a false statement about the booking.
		slog.ErrorContext(r.Context(), "history", "error", err)
		writeError(w, http.StatusBadGateway, "history_unavailable")
		return
	}
	entries := make([]historyEntry, len(page.Events))
	for index, event := range page.Events {
		entries[index] = historyEntry{At: event.Timestamp, Action: event.Action, Outcome: event.Outcome, Changes: event.Changes}
		if event.Actor != nil {
			entries[index].Actor = event.Actor.Name
		}
	}
	answer := map[string]any{"history": entries}
	if page.NextCursor != "" {
		answer["next"] = "?" + url.Values{
			"cursor": {page.NextCursor}, "from": {page.Range.From.Format(time.RFC3339Nano)}, "to": {page.Range.To.Format(time.RFC3339Nano)},
		}.Encode()
	}
	writeJSON(w, http.StatusOK, answer)
}

func writeError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value) // The client has gone when this fails.
}
