package com.joodlab.logbird;

/**
 * An event as every delivery attempt sends it.
 *
 * @param id the stable event id. Logbird stores one event per id.
 * @param body the event's redacted JSON. Store and resend it unchanged: other content under the same id is refused.
 */
public record PreparedEvent(String id, String body) {
    /** Leaves the body out, so logging cannot leak it. */
    @Override
    public String toString() {
        return "PreparedEvent[id=" + id + "]";
    }
}
