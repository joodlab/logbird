package com.joodlab.logbird;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;

/**
 * The only events a {@link ViewerToken} can read. Logbird enforces it on every request; no query widens it. Take the
 * tenant from authenticated state, never from request input.
 *
 * @param tenantId the event's {@code tenant.id} must equal it
 * @param target when set, the event must have this target
 * @param actionPrefixes when not empty, the action must start with one of these
 * @param mask fields to hide in every returned event
 */
@JsonInclude(JsonInclude.Include.NON_EMPTY)
public record ReadScope(String tenantId, Target target, Set<String> actionPrefixes, Set<Mask> mask) {
    public record Target(String type, String id) {}

    public enum Mask {
        @JsonProperty("ip")
        IP,
        @JsonProperty("user_agent")
        USER_AGENT,
        /** Replaces the email of the actor and the impersonator, and a name that contains one, with a stable pseudonym. */
        @JsonProperty("actor_email")
        ACTOR_EMAIL
    }

    public ReadScope {
        Objects.requireNonNull(tenantId, "tenantId");
        actionPrefixes = actionPrefixes == null ? Set.of() : Set.copyOf(actionPrefixes);
        mask = mask == null ? Set.of() : Set.copyOf(mask);
    }

    /** Everything of one tenant. */
    public static ReadScope tenant(String tenantId) {
        return new ReadScope(tenantId, null, null, null);
    }

    /** Only events that name this record. */
    public ReadScope target(String type, String id) {
        return new ReadScope(tenantId, new Target(type, id), actionPrefixes, mask);
    }

    public ReadScope actionPrefixes(String... prefixes) {
        return new ReadScope(tenantId, target, new LinkedHashSet<>(List.of(prefixes)), mask);
    }

    public ReadScope mask(Mask... masks) {
        return new ReadScope(tenantId, target, actionPrefixes, new LinkedHashSet<>(List.of(masks)));
    }
}
