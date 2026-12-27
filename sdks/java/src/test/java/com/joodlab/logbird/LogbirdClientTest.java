package com.joodlab.logbird;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.joodlab.logbird.Delivery.Delivered;
import com.joodlab.logbird.Delivery.Problem;
import com.joodlab.logbird.Delivery.Rejected;
import com.joodlab.logbird.Delivery.Unsettled;
import java.io.IOException;
import java.net.URI;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class LogbirdClientTest {
    private static final List<PreparedEvent> EVENTS = List.of(event("a"), event("b"), event("c"));
    private StubLogbird logbird;

    @BeforeEach
    void start() throws IOException {
        logbird = new StubLogbird();
    }

    @AfterEach
    void stop() {
        logbird.close();
    }

    @Test
    void sendsTheStoredBytesAndReportsEachEvent() {
        logbird.answer(202, """
                {"accepted":2,"ids":["c","a"],"rejected":[{"index":1,"reason":"r","code":"duplicate_id_conflict"}],
                 "warnings":[{"index":2,"reason":"r","code":"outside_retention"},{"index":2,"reason":"r"}]}""");
        Delivery delivery = client().deliver(EVENTS);
        assertEquals(
                List.of(new Delivered(List.of()), new Rejected("duplicate_id_conflict"), new Delivered(List.of("outside_retention", "adjusted"))),
                delivery.outcomes());
        assertTrue(delivery.settled());

        StubLogbird.Request request = logbird.requests.get(0);
        assertEquals("/v1/events", request.path());
        assertEquals("{\"events\":[{\"id\":\"a\"},{\"id\":\"b\"},{\"id\":\"c\"}]}", request.body());
        assertEquals(List.of("Bearer test-key"), request.headers().get("Authorization"));
        assertEquals(List.of("subset"), request.headers().get("Logbird-Retry"));
        assertEquals(List.of("java/" + System.getProperty("project.version")), request.headers().get("X-logbird-sdk"));
    }

    @Test
    void aPartial503SettlesOnlyTheEventsItAccountsFor() {
        logbird.answer(503, """
                {"error":{"code":"ingest_pending","message":"m","details":{"accepted":1,"ids":["a"],
                 "rejected":[{"index":2,"reason":"r","code":"invalid_event"}],"warnings":[],"indices":[1],"eventIds":["b"]}}}""",
                Map.of("Retry-After", "7"));
        Delivery delivery = client().deliver(EVENTS);
        assertEquals(List.of(new Delivered(List.of()), new Unsettled(), new Rejected("invalid_event")), delivery.outcomes());
        assertEquals(Optional.of(new Problem("ingest_pending", 503)), delivery.problem());
        assertEquals(Optional.of(Duration.ofSeconds(7)), delivery.retryAfter());
    }

    @Test
    void anEventTheServerDidNotCheckIsUnsettled() {
        logbird.answer(202, """
                {"accepted":2,"ids":["a","b"],"rejected":[{"index":2,"reason":"r","code":"unverified_after_parse_failure"}],"warnings":[]}""");
        assertEquals(List.of(new Delivered(List.of()), new Delivered(List.of()), new Unsettled()), client().deliver(EVENTS).outcomes());
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "<html>ok</html>",
        "{}",
        "{\"accepted\":3,\"ids\":[\"a\",\"b\"],\"rejected\":[]}",
        "{\"accepted\":2,\"ids\":[\"a\",\"b\"],\"rejected\":[]}",
        "{\"accepted\":3,\"ids\":[\"a\",\"b\",\"other\"],\"rejected\":[]}",
        "{\"accepted\":2,\"ids\":[\"a\",\"b\"],\"rejected\":[{\"index\":9,\"code\":\"invalid_event\"}]}",
    })
    void aSuccessThatDoesNotAccountForEveryEventSettlesNone(String body) {
        logbird.answer(202, body);
        assertUnsettled(new Problem("unacknowledged", 202));
    }

    @Test
    void anUnclearAnswerLeavesEveryEventUnsettled() {
        logbird.answer(503, "{\"error\":{\"code\":\"ingest_pending\",\"details\":{\"accepted\":1,\"ids\":[\"a\"],\"rejected\":[],\"indices\":[1],\"eventIds\":[\"b\"]}}}");
        assertUnsettled(new Problem("ingest_pending", 503));
        logbird.answer(401, "{\"error\":{\"code\":\"unauthorized\"}}");
        assertUnsettled(new Problem("unauthorized", 401));
        logbird.answer(302, "", Map.of("Location", "http://127.0.0.1:1/"));
        assertUnsettled(new Problem("redirect", 302));
        logbird.answer(502, "bad gateway");
        assertUnsettled(new Problem("http_error", 502));
        logbird.dropConnection();
        assertUnsettled(new Problem("request_failed", 0));
        logbird.answer(202, "x".repeat(5 * 1024 * 1024));
        assertUnsettled(new Problem("response_too_large", 0));
    }

    @Test
    void theTimeoutCoversABodyThatStalls() {
        logbird.stallBody(1500);
        LogbirdClient client = new LogbirdClient(logbird.options("test-key").timeout(Duration.ofMillis(200)));
        assertEquals(Optional.of(new Problem("timeout", 0)), client.deliver(EVENTS).problem());
    }

    @Test
    void anInterruptIsReportedAndKept() {
        logbird.stallBody(200);
        Thread.currentThread().interrupt();
        Delivery delivery = client().deliver(EVENTS);
        assertTrue(Thread.interrupted());
        assertEquals(Optional.of(new Problem("interrupted", 0)), delivery.problem());
    }

    @Test
    void keepsTheKeyOffPlainHttpAndOutOfText() {
        URI remote = URI.create("http://audit.example.com");
        assertThrows(IllegalArgumentException.class, () -> LogbirdOptions.of(remote, "test-key"));
        assertThrows(IllegalArgumentException.class, () -> LogbirdOptions.of(URI.create("https://audit.example.com"), " "));
        assertFalse(LogbirdOptions.insecure(remote, "test-key").toString().contains("test-key"));
    }

    private void assertUnsettled(Problem problem) {
        Delivery delivery = client().deliver(EVENTS);
        assertEquals(List.of(new Unsettled(), new Unsettled(), new Unsettled()), delivery.outcomes());
        assertEquals(Optional.of(problem), delivery.problem());
    }

    private LogbirdClient client() {
        return new LogbirdClient(logbird.options("test-key"));
    }

    private static PreparedEvent event(String id) {
        return new PreparedEvent(id, "{\"id\":\"" + id + "\"}");
    }
}
