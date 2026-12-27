package com.joodlab.logbird;

import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;

/**
 * @param nextCursor null on the last page
 * @param total matching events on every page. A lower bound when {@code totalExact} is false.
 */
public record HistoryPage(@JsonProperty("data") List<StoredEvent> events, String nextCursor, long total, Boolean totalExact) {
    public HistoryPage {
        events = List.copyOf(events);
        // Servers that do not say count exactly up to this number.
        if (totalExact == null) totalExact = total < 10_001;
    }
}
