package com.joodlab.logbird;

import java.time.Duration;
import java.util.List;
import java.util.Optional;

/**
 * What one delivery attempt established.
 *
 * @param outcomes one per event, in the order sent
 * @param problem why at least one event is unsettled; empty when every event is settled
 * @param retryAfter how long Logbird asked to wait, when it did
 */
public record Delivery(List<Outcome> outcomes, Optional<Problem> problem, Optional<Duration> retryAfter) {
    /** Only an answer from Logbird about the event settles it. */
    public sealed interface Outcome permits Delivered, Rejected, Unsettled {}

    /**
     * Stored, now or by an earlier attempt.
     *
     * @param warnings codes such as {@code targets_truncated}; {@code adjusted} for a warning without one
     */
    public record Delivered(List<String> warnings) implements Outcome {}

    /** Refused for its own content. Sending it again gives the same answer. */
    public record Rejected(String code) implements Outcome {}

    /** Not confirmed. It may already be stored. Send the same id and body again: that never stores it twice. */
    public record Unsettled() implements Outcome {}

    /**
     * @param code Logbird's code, or {@code timeout}, {@code interrupted}, {@code request_failed}, {@code redirect},
     *     {@code http_error}, {@code response_too_large} or {@code unacknowledged}
     * @param status the HTTP status, or 0 without an answer
     */
    public record Problem(String code, int status) {}

    public boolean settled() {
        return problem.isEmpty();
    }
}
