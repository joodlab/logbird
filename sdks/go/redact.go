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
	// Patterns are replaced inside every string value, after the built-in detectors.
	Patterns []ValuePattern
	// NoDetectors turns the built-in detectors for credentials and card numbers off.
	NoDetectors bool
	// Replacement is "[redacted]" when empty.
	Replacement string
}

// ValuePattern is text to replace inside string values.
type ValuePattern struct {
	Pattern *regexp.Regexp
	// Replacement is literal text. It defaults to Redaction.Replacement.
	Replacement string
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
	addKeys []string
}

// redactJSON applies the rules of the TypeScript SDK's redact() to the JSON of one event.
func redactJSON(raw []byte, options *Redaction) ([]byte, error) {
	r := redactor{}
	if options != nil {
		r.Redaction = *options
	}
	if r.Replacement == "" {
		r.Replacement = defaultReplacement
	}
	for _, key := range r.AddKeys {
		r.addKeys = append(r.addKeys, asciiLower(key))
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var event map[string]any
	if err := decoder.Decode(&event); err != nil {
		return nil, &Error{Code: "redaction_failed", cause: err}
	}
	if err := r.object(event, eventLevel, false, false, 1); err != nil {
		return nil, err
	}
	return encodeJSON(event)
}

// object redacts the members of an object. all replaces everything but identifiers and values replaces before and after.
func (r *redactor) object(object map[string]any, at *level, all, values bool, depth int) error {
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
		matched := all || values && (key == "before" || key == "after") || r.matchesKey(key)
		next := at.objects[key]
		switch child := value.(type) {
		case map[string]any:
			if next != nil && next != targetsList {
				if err := r.object(child, next, matched, false, depth+1); err != nil {
					return err
				}
				continue
			}
		case []any:
			if next == targetsList {
				if err := r.targets(child, matched, depth+1); err != nil {
					return err
				}
				continue
			}
			if !matched && at == eventLevel && key == "changes" {
				if err := r.changes(child, depth+1); err != nil {
					return err
				}
				continue
			}
		}
		redacted, err := r.value(value, matched, depth)
		if err != nil {
			return err
		}
		object[key] = redacted
	}
	return nil
}

// targets never replaces a target as a whole: it keeps its type and id.
func (r *redactor) targets(targets []any, all bool, depth int) error {
	return r.entries(targets, all, depth, func(target map[string]any, matched bool) (any, error) {
		return target, r.object(target, targetLevel, matched, false, depth+1)
	})
}

func (r *redactor) changes(changes []any, depth int) error {
	return r.entries(changes, false, depth, func(change map[string]any, matched bool) (any, error) {
		if matched {
			return r.Replacement, nil
		}
		field, ok := change["field"].(string)
		return change, r.object(change, changeLevel, false, ok && r.matchesChangeField(field), depth+1)
	})
}

func (r *redactor) entries(list []any, all bool, depth int, visit func(object map[string]any, matched bool) (any, error)) error {
	for index, entry := range list {
		matched := all || r.matchesKey(strconv.Itoa(index))
		var err error
		if object, ok := entry.(map[string]any); ok {
			list[index], err = visit(object, matched)
		} else {
			list[index], err = r.value(entry, matched, depth)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func (r *redactor) value(value any, matched bool, depth int) (any, error) {
	if matched {
		return r.Replacement, nil
	}
	switch value := value.(type) {
	case string:
		return r.scan(value), nil
	case map[string]any:
		return value, r.object(value, nested, false, false, depth+1)
	case []any:
		if depth >= maxDepth {
			return nil, &Error{Code: "event_invalid", detail: "values nest too deeply"}
		}
		for index, entry := range value {
			redacted, err := r.value(entry, r.matchesKey(strconv.Itoa(index)), depth+1)
			if err != nil {
				return nil, err
			}
			value[index] = redacted
		}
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
