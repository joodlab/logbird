package com.joodlab.logbird;

import java.time.Instant;

/**
 * Which part of the scope's history to read.
 *
 * @param q a filter in the Logbird query language, or null
 * @param from inclusive
 * @param to exclusive
 * @param limit events per page, 1 to 200
 * @param ascending oldest first; otherwise newest first
 * @param cursor {@link HistoryPage#nextCursor} of the previous page, or null. Keep every other value the same with it.
 */
public record HistoryQuery(String q, Instant from, Instant to, int limit, boolean ascending, String cursor) {
    private static final Instant EARLIEST = Instant.parse("1900-01-01T00:00:00Z");
    private static final Instant LATEST = Instant.parse("2299-12-31T23:59:59.999Z");

    /** All events, newest first, 50 a page. Logbird itself defaults to the last 24 hours. */
    public static HistoryQuery all() {
        return new HistoryQuery(null, EARLIEST, LATEST, 50, false, null);
    }

    public HistoryQuery q(String q) {
        return new HistoryQuery(q, from, to, limit, ascending, cursor);
    }

    public HistoryQuery between(Instant from, Instant to) {
        return new HistoryQuery(q, from, to, limit, ascending, cursor);
    }

    public HistoryQuery limit(int limit) {
        return new HistoryQuery(q, from, to, limit, ascending, cursor);
    }

    public HistoryQuery oldestFirst() {
        return new HistoryQuery(q, from, to, limit, true, cursor);
    }

    public HistoryQuery cursor(String cursor) {
        return new HistoryQuery(q, from, to, limit, ascending, cursor);
    }
}
