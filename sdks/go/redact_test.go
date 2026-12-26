package logbird

import (
	"encoding/json"
	"errors"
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

var detectors = map[string]Detectors{
	"privateKey": DetectPrivateKey, "urlCredentials": DetectURLCredentials, "authorization": DetectAuthorization, "jwt": DetectJWT,
	"apiKey": DetectAPIKey, "paymentCard": DetectPaymentCard, "email": DetectEmail, "phone": DetectPhone, "iban": DetectIBAN, "ipv4": DetectIPv4,
}

// options maps a case of the shared fixture to this SDK.
func (c parityCase) options(t *testing.T) Redaction {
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
	options := Redaction{
		Keys: compile(c.Keys), AddKeys: c.AddKeys, ChangeFields: compile(c.ChangeFields),
		Paths: c.Paths, KeepPaths: c.KeepPaths, Replacement: c.Replacement,
	}
	var values struct {
		Builtins json.RawMessage
		Patterns []struct {
			Pattern     string
			Replacement *string
		}
	}
	switch string(c.Values) {
	case "", "null":
	case "false":
		options.Disable = SecretDetectors
	default:
		if err := json.Unmarshal(c.Values, &values); err != nil {
			t.Fatal(err)
		}
	}
	if string(values.Builtins) == "false" {
		options.Disable = SecretDetectors
	} else if values.Builtins != nil {
		var builtins map[string]bool
		if err := json.Unmarshal(values.Builtins, &builtins); err != nil {
			t.Fatal(err)
		}
		for name, on := range builtins {
			if detectors[name] == 0 {
				t.Fatalf("this SDK has no detector %q", name)
			}
			if on {
				options.Enable |= detectors[name]
			} else {
				options.Disable |= detectors[name]
			}
		}
	}
	for _, pattern := range values.Patterns {
		if pattern.Pattern == "(?=ref)" {
			pattern.Pattern = `\b` // RE2 has no lookahead. Both match only empty text, which must insert nothing.
		}
		options.Patterns = append(options.Patterns, ValuePattern{regexp.MustCompile(pattern.Pattern), pattern.Replacement})
	}
	return options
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
			Name, Path string
			Input      map[string]any
		}
		Cases []parityCase
	}
	if err := json.Unmarshal(content, &fixture); err != nil {
		t.Fatal(err)
	}
	for _, test := range fixture.Cases {
		t.Run(test.Name, func(t *testing.T) {
			options := test.options(t)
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
	for _, test := range fixture.InvalidIdentifiers {
		raw, _ := json.Marshal(test.Input)
		for _, options := range []*Redaction{nil, {Paths: []string{test.Path}}, {KeepPaths: []string{test.Path}}} {
			if _, err := redactJSON(raw, options); err == nil {
				t.Errorf("%s was accepted", test.Name)
			}
		}
	}
	ordinary := map[string]any{"metadata": fixture.OrdinaryAuditValues}
	want := redactValue(t, ordinary, &Redaction{Disable: SecretDetectors})
	for _, options := range []*Redaction{nil, {Enable: PersonalDetectors, KeepPaths: []string{"metadata.phoneId.*", "metadata.version.*"}}} {
		if got := redactValue(t, ordinary, options); !reflect.DeepEqual(got, want) {
			t.Error("the detectors changed an ordinary audit value")
		}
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

func scanWith(t *testing.T, options Redaction, text string) string {
	t.Helper()
	r, err := compileRedaction(&options)
	if err != nil {
		t.Fatal(err)
	}
	return r.scan(text)
}

func TestSecretsNextToEachOther(t *testing.T) {
	key := "lb_ingest_" + strings.Repeat("0", 32)
	token := "eyJhbGciOi.eyJzdWIi.c2ln"
	for input, want := range map[string]string{
		"":                          "",
		key + " " + key + "," + key: "[redacted] [redacted],[redacted]",
		token + " " + token + ".":   "[redacted] [redacted].",
		"a://u:p@h b://u:q@h":       "a://u:[redacted]@h b://u:[redacted]@h",
		"Authorization: Bearer one, authorization=basic two": "Authorization: Bearer [redacted], authorization=basic [redacted]",
		"Bearer basic Authorization: Bearer three":           "Bearer basic Authorization: Bearer [redacted]",
		"4242 4242 4242 4242 and 4242424242424242":           "****4242 and ****4242",
	} {
		if got := scanWith(t, Redaction{}, input); got != want {
			t.Errorf("%q became %q, want %q", input, got, want)
		}
	}
}

func TestPersonalDetectors(t *testing.T) {
	// The results of the TypeScript SDK for the same text and detectors.
	for input, want := range map[string]string{
		"ava@example.test,ben@example.test;c@d.example.test.": "a***@***.test,b***@***.test;c***@***.test.",
		"a@b.test%x@y.test":                                      "a***@***.test%x@y.test",
		"a@b.test-x a@b.test.1 a@b.1":                            "a@b.test-x a@b.test.1 a@b.1",
		"+44 20 7946 0958x +44 20 7946 0958 x":                   "+44 20 7946 0958x +****0958 x",
		"+442079460958+442079460958":                             "+****0958+442079460958",
		"+1234567 +12345678 +442079460958_":                      "+1234567 +****5678 +442079460958_",
		"203.0.113.9,203.0.113.10.":                              "***.***.***.9,***.***.***.10.",
		"1.2.3.4.5 01.2.3.4 1.2.3.256":                           "1.2.3.4.5 01.2.3.4 1.2.3.256",
		"GB82 WEST 1234 5698 7654 32 33 GB82WEST12345698765432x": "****5432 33 GB82WEST12345698765432x",
		"XX82 WEST 1234 5698 7654 32 GB82WEST1234569876543":      "XX82 WEST 1234 5698 7654 32 GB82WEST1234569876543",
	} {
		if got := scanWith(t, Redaction{Enable: PersonalDetectors}, input); got != want {
			t.Errorf("%q became %q, want %q", input, got, want)
		}
		if got := scanWith(t, Redaction{}, input); got != input {
			t.Errorf("personal data is redacted by default: %q became %q", input, got)
		}
	}
	const both = "a@b.test 4242424242424242"
	if got := scanWith(t, Redaction{Enable: DetectEmail, Disable: DetectPaymentCard}, both); got != "a***@***.test 4242424242424242" {
		t.Errorf("got %q", got)
	}
	if got := scanWith(t, Redaction{Enable: DetectEmail, Disable: DetectEmail | SecretDetectors}, both); got != both {
		t.Errorf("Disable does not win: %q", got)
	}
}

func TestRedactionOptions(t *testing.T) {
	for _, path := range []string{"", ".", "a.", ".a", "a..b", "a*", "**", "*a", `a\`, `a\b`, "a.*b"} {
		for _, options := range []Redaction{{Paths: []string{"ok", path}}, {KeepPaths: []string{"ok", path}}} {
			var failure *Error
			if err := options.Validate(); !errors.As(err, &failure) || failure.Code != "redaction_options_invalid" || !strings.Contains(failure.Error(), "aths[1]") {
				t.Errorf("%q: %v", path, err)
			}
			if _, err := Prepare(Event{Action: "x"}, &options); err == nil {
				t.Errorf("an event was prepared without the rule %q", path)
			}
			if _, err := NewClient(Config{Endpoint: "https://a.example.test", IngestKey: "fictional", Redaction: &options}); err == nil {
				t.Errorf("a client was created with the rule %q", path)
			}
		}
	}
	if err := (&Redaction{Patterns: []ValuePattern{{}}}).Validate(); err == nil {
		t.Error("a pattern without an expression was accepted")
	}
	for _, options := range []*Redaction{nil, {}, {Paths: []string{"*", "a.*.b", `a\.b.\*.\\`, "é. "}}} {
		if err := options.Validate(); err != nil {
			t.Error(err)
		}
	}
}
