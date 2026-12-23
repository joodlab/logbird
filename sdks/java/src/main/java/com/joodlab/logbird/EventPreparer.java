package com.joodlab.logbird;

import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.Objects;
import java.util.UUID;
import java.util.regex.Pattern;
import tools.jackson.core.JacksonException;
import tools.jackson.core.json.JsonWriteFeature;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * Fixes an event's id, time and redacted JSON, once, before anything is stored or sent. Thread-safe.
 */
public final class EventPreparer {
    /** The most UTF-8 bytes Logbird accepts for one event. */
    public static final int MAX_EVENT_BYTES = 256 * 1024;

    private static final int MAX_ID_LENGTH = 256;
    /** Whitespace that Logbird trims, which would make its answer name another id. */
    private static final Pattern PADDED = Pattern.compile("\\A[\\s\\p{Z}\\uFEFF]|[\\s\\p{Z}\\uFEFF]\\z");
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final JsonMapper JSON = JsonMapper.builder().enable(DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS).build();
    private static final JsonMapper ASCII_JSON = JsonMapper.builder().enable(JsonWriteFeature.ESCAPE_NON_ASCII).build();

    private final Redaction redaction;

    public EventPreparer(Redaction redaction) {
        this.redaction = Objects.requireNonNull(redaction, "redaction");
    }

    /**
     * Prepares an event for storage or delivery.
     *
     * @throws LogbirdException {@code event_invalid} for a blank action, an id Logbird refuses or a value that is not
     *     JSON or nests deeper than 500 levels, and {@code event_too_large} over 256 KB. Thrown inside your transaction, it stops the business write too.
     */
    public PreparedEvent prepare(AuditEvent event) {
        ObjectNode tree;
        try {
            // As text first: that stops at 500 levels, where building a tree from a value that contains itself would not.
            tree = (ObjectNode) JSON.readTree(JSON.writeValueAsString(event.members()));
        } catch (JacksonException e) {
            // The cause can quote the value, so it is not attached.
            throw new LogbirdException("event_invalid", "An event value cannot be written as JSON");
        }
        String id = tree.has("id") ? tree.get("id").stringValue() : uuidV7();
        if (!validId(id)) throw new LogbirdException("event_invalid", "The event id is blank, too long, padded or not valid Unicode");
        if (tree.get("action").stringValue().isBlank()) throw new LogbirdException("event_invalid", "The event has no action");
        tree.put("id", id);
        if (!tree.has("occurredAt")) tree.put("occurredAt", Instant.now().truncatedTo(ChronoUnit.MILLIS).toString());
        String body = write(redaction.apply(tree));
        if (body.getBytes(StandardCharsets.UTF_8).length > MAX_EVENT_BYTES)
            throw new LogbirdException("event_too_large", "The event exceeds 256 KB");
        return new PreparedEvent(id, body);
    }

    private static String write(ObjectNode tree) {
        String body = JSON.writeValueAsString(tree);
        // Text with an unpaired surrogate has no UTF-8 form. Escaped, it reaches the database and Logbird as it was.
        return encodable(body) ? body : ASCII_JSON.writeValueAsString(tree);
    }

    private static boolean validId(String id) {
        return !id.isEmpty() && id.length() <= MAX_ID_LENGTH && id.indexOf('\0') < 0 && !PADDED.matcher(id).find() && encodable(id);
    }

    private static boolean encodable(String text) {
        return StandardCharsets.UTF_8.newEncoder().canEncode(text);
    }

    /** RFC 9562 version 7, so ids sort by creation time. */
    private static String uuidV7() {
        long random = RANDOM.nextLong();
        long high = System.currentTimeMillis() << 16 | 0x7000 | random & 0x0fff;
        long low = 0x8000_0000_0000_0000L | RANDOM.nextLong() >>> 2;
        return new UUID(high, low).toString();
    }
}
