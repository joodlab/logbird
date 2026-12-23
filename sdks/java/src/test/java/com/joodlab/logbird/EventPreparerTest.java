package com.joodlab.logbird;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.joodlab.logbird.AuditEvent.Change;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

class EventPreparerTest {
    private static final JsonMapper JSON = new JsonMapper();
    private final EventPreparer preparer = new EventPreparer(Redaction.defaults());

    @Test
    void fixesAnIdAndATimeThatTheBodyCarries() {
        PreparedEvent first = preparer.prepare(AuditEvent.builder("booking.confirmed").build());
        PreparedEvent second = preparer.prepare(AuditEvent.builder("booking.confirmed").build());
        assertNotEquals(first.id(), second.id());
        assertEquals(7, UUID.fromString(first.id()).version());
        assertEquals(2, UUID.fromString(first.id()).variant());
        JsonNode body = JSON.readTree(first.body());
        assertEquals(first.id(), body.get("id").stringValue());
        assertTrue(Math.abs(Instant.parse(body.get("occurredAt").stringValue()).toEpochMilli() - System.currentTimeMillis()) < 60_000);
    }

    @Test
    void keepsAnIdAndTimeOfYourOwnSoPreparingAgainGivesTheSameBytes() {
        AuditEvent event = AuditEvent.builder("booking.imported").id("import-7").occurredAt(Instant.parse("2026-12-01T10:00:00.123456Z")).build();
        assertEquals(preparer.prepare(event), preparer.prepare(event));
        assertEquals("{\"action\":\"booking.imported\",\"id\":\"import-7\",\"occurredAt\":\"2026-12-01T10:00:00.123Z\"}", preparer.prepare(event).body());
    }

    @Test
    void writesNullAbsentAndExactNumbersAsGiven() {
        String body = preparer.prepare(AuditEvent.builder("booking.changed")
                .change(Change.of("note", null, "Late arrival"))
                .change(Change.added("deposit", new BigDecimal("19.90")))
                .change(Change.removed("guestId", 9_007_199_254_740_993L))
                .build()).body();
        assertTrue(body.contains("""
                "changes":[{"field":"note","after":"Late arrival","before":null},{"field":"deposit","after":19.90},\
                {"field":"guestId","before":9007199254740993}]"""), body);
    }

    @Test
    void keepsAnUnpairedSurrogateReadableAfterUtf8() {
        String body = preparer.prepare(AuditEvent.builder("booking.changed").description("é \ud83d").build()).body();
        assertTrue(body.contains("\\uD83D"), body);
        assertEquals("é \ud83d", JSON.readTree(body).get("description").stringValue());
    }

    @ParameterizedTest
    @ValueSource(strings = {"", " ", " padded", "padded\u00a0", "nul\0", "half\ud83d"})
    void refusesAnIdLogbirdWouldRefuseOrRename(String id) {
        assertRefused("event_invalid", AuditEvent.builder("booking.confirmed").id(id));
    }

    @Test
    void refusesWhatCannotBeStored() {
        assertRefused("event_invalid", AuditEvent.builder(" "));
        assertRefused("event_invalid", AuditEvent.builder("a").id("x".repeat(257)));
        assertRefused("event_too_large", AuditEvent.builder("a").metadata("text", "x".repeat(EventPreparer.MAX_EVENT_BYTES)));
        assertRefused("event_invalid", AuditEvent.builder("a").metadata("broken", new Object() {
            @SuppressWarnings("unused")
            public String getValue() {
                throw new IllegalStateException("guest secret");
            }
        }));
    }

    @Test
    void refusesAValueThatContainsItselfOrNestsTooDeep() {
        Map<String, Object> loop = new HashMap<>();
        loop.put("self", loop);
        assertRefused("event_invalid", AuditEvent.builder("a").metadata("loop", loop));
        Object deep = "end";
        for (int i = 0; i < 1000; i++) deep = List.of(deep);
        assertRefused("event_invalid", AuditEvent.builder("a").metadata("deep", deep));
    }

    private void assertRefused(String code, AuditEvent.Builder event) {
        LogbirdException refusal = assertThrows(LogbirdException.class, () -> preparer.prepare(event.build()));
        assertEquals(code, refusal.code());
        assertNull(refusal.getCause());
    }
}
