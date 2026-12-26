package logbird

import (
	"bytes"
	"encoding/json"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

const defaultReplacement = "[redacted]"

// Redaction decides what is replaced before an event is stored or sent. The zero value applies the default rules: a
// value under a key such as "password", "token" or "apiKey" is replaced at any depth, also in Change.Before and
// Change.After when Change.Field has such a name, and credentials and card numbers are replaced inside other strings.
//
// Identifiers are never redacted: ids, types, versions, commit states and the correlation ids of the context. Do not
// use a secret or personal data as an identifier.
type Redaction struct {
	// Keys replaces the default key rule. It matches any part of a key. (?i) also folds a few letters outside ASCII.
	Keys *regexp.Regexp
	// AddKeys are further names, matched as any part of a key without regard to ASCII case.
	AddKeys []string
	// ChangeFields replaces the rule for Change.Field, which is otherwise the key rule on the name and on each of its
	// parts between dots.
	ChangeFields *regexp.Regexp
	// Paths are exact places to redact, whatever their key, such as "metadata.guest.name" or "targets.*.name". They
	// start at the event and use its JSON names. "*" stands for one key or index. A backslash makes a dot, a star or a
	// backslash part of a name.
	Paths []string
	// KeepPaths are exact places that keep their value although their own key matches or a detector would change it.
	// What is below them is still checked. Paths, ChangeFields and a match on a whole party or the context win.
	KeepPaths []string
	// Enable and Disable change which detectors look inside string values. SecretDetectors run by default.
	Enable, Disable Detectors
	// Patterns are replaced inside every string value, after the detectors.
	Patterns []ValuePattern
	// Replacement is "[redacted]" when nil.
	Replacement *string
}

// ValuePattern is text to replace inside string values.
type ValuePattern struct {
	Pattern *regexp.Regexp
	// Replacement is literal text. Nil means Redaction.Replacement.
	Replacement *string
}

// Detectors is a set of built-in detectors. Combine them with |.
type Detectors uint16

const (
	DetectPrivateKey Detectors = 1 << iota
	DetectURLCredentials
	DetectAuthorization
	DetectJWT
	DetectAPIKey
	// DetectPaymentCard keeps the last four digits.
	DetectPaymentCard
	// DetectEmail keeps the first letter and the top-level domain.
	DetectEmail
	// DetectPhone finds numbers with a + and a country code, and keeps the last four digits.
	DetectPhone
	// DetectIBAN keeps the last four characters.
	DetectIBAN
	// DetectIPv4 keeps the last number.
	DetectIPv4

	// SecretDetectors run by default.
	SecretDetectors = DetectPrivateKey | DetectURLCredentials | DetectAuthorization | DetectJWT | DetectAPIKey | DetectPaymentCard
	// PersonalDetectors run only when enabled.
	PersonalDetectors = DetectEmail | DetectPhone | DetectIBAN | DetectIPv4
)

// Validate returns an [*Error] for a path or a pattern that cannot be used. NewClient and outbox.New call it.
func (r *Redaction) Validate() error {
	_, err := compileRedaction(r)
	return err
}

// secretKeys is matched against a key in ASCII lower case, so that it cannot match look-alike letters.
var secretKeys = regexp.MustCompile(`passw(or)?d|secret|token|otp|api[-_]?key|authorization|cookie|credential|private[-_]?key`)

// level is a place in an event that has identifiers or objects with identifiers.
type level struct {
	identifiers []string
	objects     map[string]*level
}

var (
	nested      = &level{}
	targetLevel = &level{identifiers: []string{"id", "type"}}
	targetsList = &level{}
	changeLevel = &level{objects: map[string]*level{
		"record": {identifiers: []string{"type", "id", "version"}},
		"commit": {identifiers: []string{"state", "id"}},
	}}
	eventLevel = &level{identifiers: []string{"id", "action"}, objects: map[string]*level{
		"actor":        {identifiers: []string{"id", "type"}},
		"impersonator": {identifiers: []string{"id"}},
		"executor":     {identifiers: []string{"id", "type", "jobId", "attempt"}},
		"tenant":       {identifiers: []string{"id"}},
		"targets":      targetsList,
		"context":      {identifiers: []string{"operationId", "parentEventId", "requestId", "traceId"}},
	}}
)

type redactor struct {
	Redaction
	addKeys     []string
	paths       pathNode
	detectors   Detectors
	replacement string
}

func compileRedaction(options *Redaction) (*redactor, error) {
	r := &redactor{replacement: defaultReplacement}
	if options != nil {
		r.Redaction = *options
	}
	if r.Replacement != nil {
		r.replacement = *r.Replacement
	}
	r.detectors = (SecretDetectors | r.Enable) &^ r.Disable
	for _, key := range r.AddKeys {
		r.addKeys = append(r.addKeys, asciiLower(key))
	}
	for index, pattern := range r.Patterns {
		if pattern.Pattern == nil {
			return nil, &Error{Code: "redaction_options_invalid", detail: "Patterns[" + strconv.Itoa(index) + "] has no Pattern"}
		}
	}
	for index, path := range r.Paths {
		if !r.paths.add(path, func(node *pathNode) { node.redact = true }) {
			return nil, &Error{Code: "redaction_options_invalid", detail: "Paths[" + strconv.Itoa(index) + "] is not a path"}
		}
	}
	for index, path := range r.KeepPaths {
		if !r.paths.add(path, func(node *pathNode) { node.keep = true }) {
			return nil, &Error{Code: "redaction_options_invalid", detail: "KeepPaths[" + strconv.Itoa(index) + "] is not a path"}
		}
	}
	return r, nil
}

// pathNode is a place that Paths and KeepPaths lead to.
type pathNode struct {
	redact, keep bool
	children     map[string]*pathNode
	// any is the child for "*".
	any *pathNode
}

// add reports whether path is well formed. mark is called with its last place.
func (n *pathNode) add(path string, mark func(*pathNode)) bool {
	name, escaped, started := "", false, false
	enter := func(wildcard bool) {
		if wildcard {
			if n.any == nil {
				n.any = &pathNode{}
			}
			n = n.any
			return
		}
		if n.children == nil {
			n.children = map[string]*pathNode{}
		}
		if n.children[name] == nil {
			n.children[name] = &pathNode{}
		}
		n = n.children[name]
	}
	wildcard := false
	for index := 0; index <= len(path); index++ {
		switch {
		case index == len(path) || path[index] == '.' && !escaped:
			if escaped || !started {
				return false
			}
			enter(wildcard)
			name, started, wildcard = "", false, false
			continue
		case wildcard:
			return false // A star is a whole segment.
		case escaped:
			if !strings.ContainsRune(`.*\`, rune(path[index])) {
				return false
			}
			escaped = false
		case path[index] == '\\':
			escaped, started = true, true
			continue
		case path[index] == '*':
			if started {
				return false
			}
			wildcard, started = true, true
			continue
		}
		name, started = name+path[index:index+1], true
	}
	mark(n)
	return true
}

// child is what the rules say about one member of an object or a list.
type child struct {
	paths []*pathNode
	// matched replaces the value. A kept value is exempt from its own key and from the detectors.
	matched, kept bool
}

func (r *redactor) child(parents []*pathNode, key string, forced bool) child {
	next := child{matched: forced}
	for _, parent := range parents {
		for _, node := range []*pathNode{parent.children[key], parent.any} {
			if node != nil {
				next.paths = append(next.paths, node)
				next.matched = next.matched || node.redact
				next.kept = next.kept || node.keep
			}
		}
	}
	next.matched = next.matched || !next.kept && r.matchesKey(key)
	return next
}

// redactJSON applies the rules of the TypeScript SDK's redact() to the JSON of one event.
func redactJSON(raw []byte, options *Redaction) ([]byte, error) {
	r, err := compileRedaction(options)
	if err != nil {
		return nil, err
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var event map[string]any
	if err := decoder.Decode(&event); err != nil {
		return nil, &Error{Code: "redaction_failed", cause: err}
	}
	if err := r.object(event, eventLevel, child{paths: []*pathNode{&r.paths}}, false, 1); err != nil {
		return nil, err
	}
	return encodeJSON(event)
}

// object redacts the members of an object. When the object itself matched, only its identifiers stay. values replaces
// before and after.
func (r *redactor) object(object map[string]any, at *level, self child, values bool, depth int) error {
	if depth > maxDepth {
		return &Error{Code: "event_invalid", detail: "values nest too deeply"}
	}
	for key, value := range object {
		if slices.Contains(at.identifiers, key) {
			switch value.(type) {
			case map[string]any, []any:
				return &Error{Code: "redaction_failed", detail: "an identifier must be text or a number"}
			}
			continue
		}
		member := r.child(self.paths, key, self.matched || values && (key == "before" || key == "after"))
		next := at.objects[key]
		var err error
		switch value := value.(type) {
		case map[string]any:
			if next != nil && next != targetsList {
				err = r.object(value, next, member, false, depth+1)
			} else {
				object[key], err = r.value(value, member, depth)
			}
		case []any:
			if next == targetsList {
				err = r.targets(value, member, depth+1)
			} else if !member.matched && at == eventLevel && key == "changes" {
				err = r.changes(value, member, depth+1)
			} else {
				object[key], err = r.value(value, member, depth)
			}
		default:
			object[key], err = r.value(value, member, depth)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// targets never replaces a target as a whole: it keeps its type and id.
func (r *redactor) targets(targets []any, self child, depth int) error {
	return r.entries(targets, self, depth, func(target map[string]any, entry child) (any, error) {
		return target, r.object(target, targetLevel, entry, false, depth+1)
	})
}

func (r *redactor) changes(changes []any, self child, depth int) error {
	return r.entries(changes, self, depth, func(change map[string]any, entry child) (any, error) {
		if entry.matched {
			return r.replacement, nil
		}
		field, ok := change["field"].(string)
		return change, r.object(change, changeLevel, entry, ok && r.matchesChangeField(field), depth+1)
	})
}

func (r *redactor) entries(list []any, self child, depth int, visit func(object map[string]any, entry child) (any, error)) error {
	for index, value := range list {
		entry := r.child(self.paths, strconv.Itoa(index), self.matched)
		var err error
		if object, ok := value.(map[string]any); ok {
			list[index], err = visit(object, entry)
		} else {
			list[index], err = r.value(value, entry, depth)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func (r *redactor) value(value any, self child, depth int) (any, error) {
	if self.matched {
		return r.replacement, nil
	}
	switch value := value.(type) {
	case string:
		if self.kept {
			return value, nil
		}
		return r.scan(value), nil
	case map[string]any:
		return value, r.object(value, nested, self, false, depth+1)
	case []any:
		if depth >= maxDepth {
			return nil, &Error{Code: "event_invalid", detail: "values nest too deeply"}
		}
		return value, r.entries(value, self, depth+1, func(object map[string]any, entry child) (any, error) {
			return r.value(object, entry, depth+1)
		})
	}
	return value, nil
}

func (r *redactor) matchesKey(key string) bool {
	lower := asciiLower(key)
	if r.Keys == nil && secretKeys.MatchString(lower) || r.Keys != nil && r.Keys.MatchString(key) {
		return true
	}
	return slices.ContainsFunc(r.addKeys, func(name string) bool { return strings.Contains(lower, name) })
}

func (r *redactor) matchesChangeField(field string) bool {
	if r.ChangeFields != nil {
		return r.ChangeFields.MatchString(field)
	}
	return r.matchesKey(field) || slices.ContainsFunc(strings.Split(field, "."), r.matchesKey)
}

func asciiLower(text string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + 'a' - 'A'
		}
		return r
	}, text)
}
