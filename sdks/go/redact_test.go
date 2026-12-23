package logbird

import (
	"encoding/json"
	"os"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

type parityCase struct {
	Name              string
	Keys              *string
	ChangeFields      *string
	Replacement       *string
	AddKeys           []string
	Paths             []string
	KeepPaths         []string
	IgnoreCase        bool
	Values            json.RawMessage
	SyntheticKeyParts [][3]any
	Input             map[string]any
	Expected          map[string]any
}

// options maps a case of the shared fixture to this SDK, or says what it needs that this SDK does not have.
func (c parityCase) options(t *testing.T) (options Redaction, missing string) {
	t.Helper()
	compile := func(source *string) *regexp.Regexp {
		if source == nil {
			return nil
		}
		if c.IgnoreCase {
			return regexp.MustCompile("(?i)" + *source)
		}
		return regexp.MustCompile(*source)
	}
	options = Redaction{Keys: compile(c.Keys), ChangeFields: compile(c.ChangeFields), AddKeys: c.AddKeys}
	if c.Replacement != nil {
		options.Replacement = *c.Replacement
	}
	var values struct {
		Builtins json.RawMessage
		Patterns []struct{ Pattern, Replacement string }
	}
	switch string(c.Values) {
	case "", "null":
	case "false":
		options.NoDetectors = true
	default:
		if err := json.Unmarshal(c.Values, &values); err != nil {
			t.Fatal(err)
		}
	}
	for _, pattern := range values.Patterns {
		if pattern.Pattern == "(?=ref)" {
			pattern.Pattern = `\b` // RE2 has no lookahead. Both match only empty text, which must insert nothing.
		}
		options.Patterns = append(options.Patterns, ValuePattern{regexp.MustCompile(pattern.Pattern), pattern.Replacement})
	}
	switch {
	case c.Paths != nil || c.KeepPaths != nil:
		return options, "paths"
	case c.Replacement != nil && *c.Replacement == "":
		return options, "an empty replacement"
	case string(values.Builtins) == "false":
		options.NoDetectors = true
	case values.Builtins != nil:
		return options, "single detectors"
	}
	return options, ""
}

// TestRedactionParity runs the fixture that the TypeScript and .NET SDKs share.
func TestRedactionParity(t *testing.T) {
	content, err := os.ReadFile("../dotnet/tests/Logbird.Tests/Fixtures/redaction-parity.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		OrdinaryAuditValues map[string]any
		InvalidIdentifiers  []struct {
			Name  string
			Input map[string]any
		}
		Cases []parityCase
	}
	if err := json.Unmarshal(content, &fixture); err != nil {
		t.Fatal(err)
	}
	missing := map[string]int{}
	for _, test := range fixture.Cases {
		options, lacks := test.options(t)
		if lacks != "" {
			missing[lacks]++
			continue
		}
		t.Run(test.Name, func(t *testing.T) {
			if test.SyntheticKeyParts != nil {
				var notes []string
				for _, part := range test.SyntheticKeyParts {
					notes = append(notes, "("+part[0].(string)+strings.Repeat(part[2].(string), int(part[1].(float64)))+")")
				}
				test.Input["metadata"] = map[string]any{"note": strings.Join(notes, " ")}
			}
			if got := redactValue(t, test.Input, &options); !reflect.DeepEqual(got, test.Expected) {
				want, _ := encodeJSON(test.Expected)
				have, _ := encodeJSON(got)
				t.Errorf("got  %s\nwant %s", have, want)
			}
		})
	}
	// A new case that this SDK cannot run must be a decision, not an accident.
	if want := map[string]int{"paths": 8, "an empty replacement": 1, "single detectors": 4}; !reflect.DeepEqual(missing, want) {
		t.Errorf("cases that need what this SDK does not have: %v, want %v", missing, want)
	}
	for _, test := range fixture.InvalidIdentifiers {
		raw, _ := json.Marshal(test.Input)
		if _, err := redactJSON(raw, nil); err == nil {
			t.Errorf("%s was accepted", test.Name)
		}
	}
	ordinary := map[string]any{"metadata": fixture.OrdinaryAuditValues}
	if got, want := redactValue(t, ordinary, nil), redactValue(t, ordinary, &Redaction{NoDetectors: true}); !reflect.DeepEqual(got, want) {
		t.Error("the detectors changed an ordinary audit value")
	}
}

func redactValue(t *testing.T, input map[string]any, options *Redaction) (redacted map[string]any) {
	t.Helper()
	raw, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	if raw, err = redactJSON(raw, options); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &redacted); err != nil {
		t.Fatal(err)
	}
	return redacted
}

func TestScanSharedSeparators(t *testing.T) {
	key := "lb_ingest_" + strings.Repeat("0", 32)
	token := "eyJhbGciOi.eyJzdWIi.c2ln"
	for input, want := range map[string]string{
		key + " " + key + "," + key:                          "[redacted] [redacted],[redacted]",
		token + " " + token + ".":                            "[redacted] [redacted].",
		"a://u:p@h b://u:q@h":                                "a://u:[redacted]@h b://u:[redacted]@h",
		"Authorization: Bearer one, authorization=basic two": "Authorization: Bearer [redacted], authorization=basic [redacted]",
		"Bearer basic Authorization: Bearer three":           "Bearer basic Authorization: Bearer [redacted]",
		"4242 4242 4242 4242 and 4242424242424242":           "****4242 and ****4242",
	} {
		if got := (&redactor{Redaction: Redaction{Replacement: defaultReplacement}}).scan(input); got != want {
			t.Errorf("%q became %q, want %q", input, got, want)
		}
	}
}
