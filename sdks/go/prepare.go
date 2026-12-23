package logbird

import (
	"bytes"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	maxEventBytes   = 256 << 10
	maxRequestBytes = 5 << 20
	maxBatch        = 1000
	maxIDLength     = 256
	// maxDepth is how deeply the parser of the server lets values nest.
	maxDepth = 1000
)

// Prepared is an event in the exact form that every attempt sends. Store and resend Body as it is.
type Prepared struct {
	ID string
	// Body is the redacted JSON text of the event.
	Body string
}

// Prepare fixes the id, the time and the redacted JSON of an event. A nil redaction applies the default rules. It
// returns an [*Error] for an event that Logbird would refuse for its id, its size or a missing action, so you learn
// that before you store it.
func Prepare(event Event, redaction *Redaction) (Prepared, error) {
	event.ID = trimSpace(event.ID)
	if event.ID == "" {
		event.ID = NewID()
	}
	switch {
	case !utf8.ValidString(event.ID) || strings.ContainsRune(event.ID, 0) || utf16Length(event.ID) > maxIDLength:
		return Prepared{}, &Error{Code: "event_invalid", detail: "the id must be at most 256 characters of valid text"}
	case trimSpace(event.Action) == "":
		return Prepared{}, &Error{Code: "event_invalid", detail: "Action is required"}
	}
	if event.OccurredAt.IsZero() {
		event.OccurredAt = time.Now()
	}
	event.OccurredAt = event.OccurredAt.UTC().Truncate(time.Millisecond)
	raw, err := json.Marshal(event)
	if err != nil {
		return Prepared{}, &Error{Code: "event_invalid", detail: "a value cannot be written as JSON", cause: err}
	}
	body, err := redactJSON(raw, redaction)
	if err != nil {
		return Prepared{}, err
	}
	if len(body) > maxEventBytes {
		return Prepared{}, &Error{Code: "event_too_large", detail: "at most 256 KiB of JSON"}
	}
	return Prepared{ID: event.ID, Body: string(body)}, nil
}

// NewID returns a new time-ordered id (UUID version 7).
func NewID() string {
	var id [16]byte
	rand.Read(id[6:]) // Never fails: crypto/rand crashes the program instead.
	binary.BigEndian.PutUint64(id[:8], uint64(time.Now().UnixMilli())<<16|uint64(id[6])<<8|uint64(id[7]))
	id[6] = id[6]&0x0f | 0x70
	id[8] = id[8]&0x3f | 0x80
	text := hex.EncodeToString(id[:])
	return text[:8] + "-" + text[8:12] + "-" + text[12:16] + "-" + text[16:20] + "-" + text[20:]
}

func encodeJSON(value any) ([]byte, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buffer.Bytes(), []byte("\n")), nil
}

// trimSpace trims what the server trims from an id. strings.TrimSpace differs on U+0085 and U+FEFF.
func trimSpace(text string) string {
	return strings.TrimFunc(text, func(r rune) bool {
		return r >= '\t' && r <= '\r' || r == '\u2028' || r == '\u2029' || r == '\ufeff' || unicode.Is(unicode.Zs, r)
	})
}

// utf16Length counts what the server counts: UTF-16 code units.
func utf16Length(text string) int {
	length := 0
	for _, r := range text {
		if r > 0xffff {
			length++
		}
		length++
	}
	return length
}
