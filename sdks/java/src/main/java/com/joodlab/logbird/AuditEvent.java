package com.joodlab.logbird;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonValue;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * Who did what to which record. Only the action is required. Pass values you chose to record, never whole entities or
 * request bodies.
 */
public final class AuditEvent {
    private final Map<String, Object> members;

    private AuditEvent(Map<String, Object> members) {
        this.members = members;
    }

    /** Starts an event. Name actions {@code <entity>.<verb>}, for example {@code booking.confirmed}. */
    public static Builder builder(String action) {
        return new Builder(action);
    }

    Map<String, Object> members() {
        return members;
    }

    /** Lists no values, so logging an event cannot leak what it holds. */
    @Override
    public String toString() {
        return "AuditEvent";
    }

    /**
     * Who caused the event, taken from authenticated state.
     *
     * @param type {@code user}, {@code service}, {@code system}, {@code api_key}, {@code integration} or {@code anonymous}
     */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Actor(String type, String id, String name, String email) {
        public static Actor user(String id, String name) {
            return new Actor("user", id, name, null);
        }

        public static Actor system(String id) {
            return new Actor("system", id, null, null);
        }
    }

    /**
     * What performed the work, when that is not the actor.
     *
     * @param type {@code api}, {@code worker}, {@code scheduler}, {@code webhook}, {@code script} or {@code service}
     */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Executor(String type, String id, String name, String jobId, Integer attempt) {
        public static Executor api(String id) {
            return new Executor("api", id, null, null, null);
        }

        public static Executor worker(String id, String jobId, int attempt) {
            return new Executor("worker", id, null, jobId, attempt);
        }
    }

    /** The customer the event belongs to. Scoped reads match {@code id} exactly. */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Tenant(String id, String name) {}

    /** A record the event affected. */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Target(String type, String id, String name) {
        public Target(String type, String id) {
            this(type, id, null);
        }
    }

    /** One field that changed. {@code null} is a value; an omitted side is not. */
    public static final class Change {
        private final Map<String, Object> members;

        private Change(Map<String, Object> members) {
            this.members = members;
        }

        public static Change of(String field, Object before, Object after) {
            return added(field, after).with("before", before);
        }

        /** The field had no earlier value. */
        public static Change added(String field, Object after) {
            return new Change(Map.of("field", Objects.requireNonNull(field, "field"))).with("after", after);
        }

        /** The field has no value any more. */
        public static Change removed(String field, Object before) {
            return new Change(Map.of("field", Objects.requireNonNull(field, "field"))).with("before", before);
        }

        /** Records that a secret changed, without either value. */
        public static Change secret(String field) {
            return of(field, Redaction.REPLACEMENT, Redaction.REPLACEMENT);
        }

        /**
         * States which record this change belongs to, for an event that changes several. List it as a target too.
         * Servers up to 0.6.1 keep it in the original payload only.
         *
         * @param version the record's version once the change applied, or null
         */
        public Change record(String type, String id, Object version) {
            Map<String, Object> record = new LinkedHashMap<>();
            record.put("type", type);
            record.put("id", id);
            if (version != null) record.put("version", version);
            return with("record", record);
        }

        /**
         * States what you checked about the write behind this change. Leave it out when you checked nothing: a successful
         * outcome does not imply it. Servers up to 0.6.1 keep it in the original payload only.
         *
         * @param state {@code committed}, {@code rolled_back} or {@code unknown}
         * @param id what finds the commit in your source, or null
         */
        public Change commit(String state, String id) {
            Map<String, Object> commit = new LinkedHashMap<>();
            commit.put("state", state);
            if (id != null) commit.put("id", id);
            return with("commit", commit);
        }

        private Change with(String key, Object value) {
            Map<String, Object> copy = new LinkedHashMap<>(members);
            copy.put(key, value);
            return new Change(copy);
        }

        @JsonValue
        Map<String, Object> members() {
            return members;
        }

        @Override
        public String toString() {
            return "Change";
        }
    }

    public static final class Builder {
        private final Map<String, Object> members = new LinkedHashMap<>();
        private final List<Target> targets = new ArrayList<>();
        private final List<Change> changes = new ArrayList<>();
        private final Map<String, Object> context = new LinkedHashMap<>();
        private final Map<String, Object> metadata = new LinkedHashMap<>();

        private Builder(String action) {
            members.put("action", Objects.requireNonNull(action, "action"));
        }

        /**
         * A stable id of your own, at most 256 characters. Set {@link #occurredAt} too: Logbird refuses an id it already
         * stored with different content. Without it, {@link EventPreparer} generates one.
         */
        public Builder id(String id) {
            return set("id", id);
        }

        /** When it happened. Defaults to the time the event is prepared. */
        public Builder occurredAt(Instant occurredAt) {
            return set("occurredAt", occurredAt.truncatedTo(ChronoUnit.MILLIS).toString());
        }

        public Builder actor(Actor actor) {
            return set("actor", actor);
        }

        /** The support person acting as the actor. */
        public Builder impersonator(Actor impersonator) {
            return set("impersonator", impersonator);
        }

        public Builder executor(Executor executor) {
            return set("executor", executor);
        }

        public Builder tenant(Tenant tenant) {
            return set("tenant", tenant);
        }

        public Builder target(String type, String id) {
            return target(new Target(type, id));
        }

        public Builder target(Target target) {
            targets.add(Objects.requireNonNull(target, "target"));
            return this;
        }

        public Builder change(Change change) {
            changes.add(Objects.requireNonNull(change, "change"));
            return this;
        }

        /** {@code success} (the default), {@code failure}, {@code denied}, {@code partial} or {@code unknown}. */
        public Builder outcome(String outcome) {
            return set("outcome", outcome);
        }

        /** {@code info} (the default), {@code notice}, {@code warning} or {@code critical}. */
        public Builder severity(String severity) {
            return set("severity", severity);
        }

        public Builder description(String description) {
            return set("description", description);
        }

        public Builder environment(String environment) {
            return set("environment", environment);
        }

        /** The external system that supplied the change, if any. */
        public Builder source(String source) {
            return set("source", source);
        }

        /** Groups everything one operation did. */
        public Builder operationId(String operationId) {
            return put(context, "operationId", operationId);
        }

        /** The event that caused this one. */
        public Builder parentEventId(String parentEventId) {
            return put(context, "parentEventId", parentEventId);
        }

        public Builder requestId(String requestId) {
            return put(context, "requestId", requestId);
        }

        public Builder traceId(String traceId) {
            return put(context, "traceId", traceId);
        }

        public Builder ip(String ip) {
            return put(context, "ip", ip);
        }

        public Builder userAgent(String userAgent) {
            return put(context, "userAgent", userAgent);
        }

        /** Any other JSON value, searchable as {@code attr.metadata.<key>}. */
        public Builder metadata(String key, Object value) {
            metadata.put(Objects.requireNonNull(key, "key"), value);
            return this;
        }

        public AuditEvent build() {
            Map<String, Object> event = new LinkedHashMap<>(members);
            if (!targets.isEmpty()) event.put("targets", List.copyOf(targets));
            if (!changes.isEmpty()) event.put("changes", List.copyOf(changes));
            if (!context.isEmpty()) event.put("context", new LinkedHashMap<>(context));
            if (!metadata.isEmpty()) event.put("metadata", new LinkedHashMap<>(metadata));
            return new AuditEvent(Collections.unmodifiableMap(event));
        }

        private Builder set(String key, Object value) {
            return put(members, key, value);
        }

        private Builder put(Map<String, Object> map, String key, Object value) {
            if (value == null) map.remove(key);
            else map.put(key, value);
            return this;
        }
    }
}
