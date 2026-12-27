package logbird

import (
	"encoding/json"
	"regexp"
	"slices"
)

var (
	rejectCodes = []string{"invalid_event", "invalid_event_id", "duplicate_id_conflict", "stored_event_unreadable"}
	warningCode = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)
)

// acknowledge settles the events that an answer accounts for. It follows packages/sdk/src/acknowledgement.ts: an answer
// that contradicts itself confirms nothing, though each well-formed rejection in it still counts. partial is for a 503,
// which also lists the positions that Logbird has not settled.
func acknowledge(answer []byte, results []Result, partial bool) {
	var receipt map[string]any
	if json.Unmarshal(answer, &receipt) != nil {
		return
	}
	position := func(value any) (int, bool) {
		number, ok := value.(float64)
		index := int(number)
		return index, ok && number >= 0 && number < float64(len(results)) && float64(index) == number
	}

	rejected, hasRejected := receipt["rejected"].([]any)
	refused := map[int]bool{}
	for _, entry := range rejected {
		rejection, _ := entry.(map[string]any)
		index, ok := position(rejection["index"])
		if _, explained := rejection["reason"].(string); !ok || !explained || refused[index] {
			continue
		}
		refused[index] = true
		code, _ := rejection["code"].(string)
		if code == "unverified_after_parse_failure" {
			continue // Logbird stopped before it reached this event. That says nothing about the event.
		}
		if !slices.Contains(rejectCodes, code) {
			code = "unknown"
		}
		results[index].State, results[index].RejectCode = Rejected, code
	}

	ids, _ := receipt["ids"].([]any)
	accepted, counted := receipt["accepted"].(float64)
	warnings, hasWarnings := receipt["warnings"].([]any)
	_, sentWarnings := receipt["warnings"]
	if ids == nil || !counted || accepted != float64(len(ids)) || len(ids) > len(results) || !hasRejected || len(rejected) != len(refused) ||
		(partial || sentWarnings) && !hasWarnings {
		return
	}

	unresolved := map[int]bool{}
	if partial {
		indices, hasIndices := receipt["indices"].([]any)
		eventIDs, hasIDs := receipt["eventIds"].([]any)
		if !hasIndices || !hasIDs || len(indices) != len(eventIDs) {
			return
		}
		for at, value := range indices {
			index, ok := position(value)
			if !ok || eventIDs[at] != results[index].ID || unresolved[index] || refused[index] {
				return
			}
			unresolved[index] = true
		}
		// Without every open position, the list of ids is ambiguous.
		if len(ids)+len(refused)+len(unresolved) != len(results) {
			return
		}
	}

	credit, candidates := map[string]int{}, map[string]int{}
	for _, value := range ids {
		id, _ := value.(string)
		if id == "" {
			return
		}
		credit[id]++
	}
	for index, result := range results {
		if !refused[index] && !unresolved[index] {
			candidates[result.ID]++
		}
	}
	for id, count := range credit {
		if count > candidates[id] {
			return
		}
		if count < candidates[id] {
			delete(credit, id) // The same id was sent more than once: do not guess which content was stored.
		}
	}
	for index := range results {
		if !refused[index] && !unresolved[index] && credit[results[index].ID] > 0 {
			results[index].State = Delivered
		}
	}
	for _, entry := range warnings {
		warning, _ := entry.(map[string]any)
		index, ok := position(warning["index"])
		if _, explained := warning["reason"].(string); !ok || !explained || results[index].State != Delivered || len(results[index].Warnings) == 6 {
			continue
		}
		code, _ := warning["code"].(string)
		if !warningCode.MatchString(code) {
			code = "adjusted"
		}
		results[index].Warnings = append(results[index].Warnings, code)
	}
}
