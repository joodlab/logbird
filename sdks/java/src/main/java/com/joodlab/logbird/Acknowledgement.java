package com.joodlab.logbird;

import com.joodlab.logbird.Delivery.Delivered;
import com.joodlab.logbird.Delivery.Outcome;
import com.joodlab.logbird.Delivery.Rejected;
import com.joodlab.logbird.Delivery.Unsettled;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import tools.jackson.databind.JsonNode;

/**
 * Reads an ingest answer (ingestResponseSchema and ingestPendingDetailsSchema in packages/contracts). An answer that does
 * not account for the events it was sent settles none of them.
 */
final class Acknowledgement {
    /** The server stopped checking before it reached the event, so this says nothing about the event. */
    private static final String UNVERIFIED = "unverified_after_parse_failure";

    private Acknowledgement() {}

    /** @param partial a 503, which must name the unsettled positions */
    static List<Outcome> read(JsonNode answer, List<PreparedEvent> events, boolean partial) {
        List<Outcome> unsettled = events.stream().<Outcome>map(event -> new Unsettled()).toList();
        JsonNode ids = answer.path("ids");
        JsonNode rejected = answer.path("rejected");
        if (!ids.isArray() || !rejected.isArray() || answer.path("accepted").asInt(-1) != ids.size()) return unsettled;

        Map<Integer, String> rejections = new HashMap<>();
        for (JsonNode entry : rejected) {
            int index = position(entry.path("index"), events);
            if (index < 0 || rejections.put(index, entry.path("code").asString("unknown")) != null) return unsettled;
        }
        Set<Integer> pending = new HashSet<>();
        if (partial) {
            JsonNode indices = answer.path("indices");
            JsonNode eventIds = answer.path("eventIds");
            if (!indices.isArray() || indices.size() != eventIds.size()) return unsettled;
            for (int i = 0; i < indices.size(); i++) {
                int index = position(indices.get(i), events);
                if (index < 0 || rejections.containsKey(index) || !pending.add(index)
                        || !events.get(index).id().equals(eventIds.get(i).asString(""))) return unsettled;
            }
        }
        // Every event is stored, refused or pending, and the stored ids are exactly the remaining ones.
        List<String> stored = new ArrayList<>();
        for (JsonNode id : ids) stored.add(id.asString(""));
        for (int i = 0; i < events.size(); i++)
            if (!rejections.containsKey(i) && !pending.contains(i) && !stored.remove(events.get(i).id())) return unsettled;
        if (!stored.isEmpty()) return unsettled;

        Map<Integer, List<String>> warnings = new HashMap<>();
        for (JsonNode warning : answer.path("warnings"))
            warnings.computeIfAbsent(warning.path("index").asInt(-1), index -> new ArrayList<>()).add(warning.path("code").asString("adjusted"));
        List<Outcome> outcomes = new ArrayList<>();
        for (int i = 0; i < events.size(); i++) {
            String code = rejections.get(i);
            if (pending.contains(i) || UNVERIFIED.equals(code)) outcomes.add(new Unsettled());
            else if (code != null) outcomes.add(new Rejected(code));
            else outcomes.add(new Delivered(List.copyOf(warnings.getOrDefault(i, List.of()))));
        }
        return List.copyOf(outcomes);
    }

    private static int position(JsonNode index, List<PreparedEvent> events) {
        return index.isIntegralNumber() && index.canConvertToInt() && index.intValue() < events.size() ? index.intValue() : -1;
    }
}
