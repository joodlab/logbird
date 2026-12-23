package com.joodlab.logbird;

import java.time.Instant;
import java.util.List;

/**
 * An event as Logbird returns it. Absent texts are empty strings, absent parties are null.
 *
 * @param timestamp when it happened
 * @param receivedAt when Logbird received it
 */
public record StoredEvent(
        String id,
        Instant timestamp,
        Instant receivedAt,
        String environment,
        String action,
        String outcome,
        String severity,
        String description,
        Actor actor,
        Actor impersonator,
        Executor executor,
        Tenant tenant,
        String source,
        List<Target> targets,
        List<Change> changes,
        Context context) {
    /** An impersonator has no type and no email. */
    public record Actor(String type, String id, String name, String email) {}

    public record Executor(String type, String id, String name, String jobId, int attempt) {}

    public record Tenant(String id, String name) {}

    public record Target(String type, String id, String name) {}

    /**
     * @param before the value as text
     * @param beforeKind {@code absent}, {@code null}, {@code string}, {@code number}, {@code boolean} or {@code json}. Null
     *     when Logbird did not record it.
     * @param record the record the producer stated, or null. Servers up to 0.6.1 never return it.
     * @param commit what the producer stated about the write, or null. Logbird does not verify it.
     */
    public record Change(String field, String before, String after, String beforeKind, String afterKind, Record record, Commit commit) {
        public record Record(String type, String id, String version) {}

        public record Commit(String state, String id) {}
    }

    public record Context(String operationId, String parentEventId, String requestId, String traceId, String ip, String userAgent) {}

    /** Lists no values but the id. */
    @Override
    public String toString() {
        return "StoredEvent[id=" + id + "]";
    }
}
