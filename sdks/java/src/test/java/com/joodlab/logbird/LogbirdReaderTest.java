package com.joodlab.logbird;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.joodlab.logbird.ReadScope.Mask;
import java.io.IOException;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class LogbirdReaderTest {
    private static final ReadScope SCOPE = ReadScope.tenant("azure-hotels").target("booking", "b-1").mask(Mask.IP, Mask.ACTOR_EMAIL);
    private static final ViewerToken TOKEN = new ViewerToken("lbv1.p.m", Instant.MAX, SCOPE);
    private StubLogbird logbird;
    private LogbirdReader reader;

    @BeforeEach
    void start() throws IOException {
        logbird = new StubLogbird();
        reader = new LogbirdReader(logbird.options("read-key"));
    }

    @AfterEach
    void stop() {
        logbird.close();
    }

    @Test
    void mintsATokenForExactlyTheScopeAsked() {
        logbird.answer(201, """
                {"token":"lbv1.p.m","expiresAt":"2026-12-23T10:15:00.000Z",
                 "scope":{"tenantId":"azure-hotels","target":{"type":"booking","id":"b-1"},"mask":["actor_email","ip"]}}""");
        ViewerToken token = reader.mintToken(SCOPE, Duration.ofMinutes(5));
        assertEquals("lbv1.p.m", token.token());
        assertFalse(token.toString().contains("lbv1"));
        StubLogbird.Request request = logbird.requests.get(0);
        assertEquals(List.of("Bearer read-key"), request.headers().get("Authorization"));
        var body = Transport.JSON.readTree(request.body());
        assertEquals(300, body.get("ttlSeconds").intValue());
        assertEquals("{\"type\":\"booking\",\"id\":\"b-1\"}", body.get("scope").get("target").toString());
        assertFalse(body.get("scope").has("actionPrefixes"));
    }

    @Test
    void refusesATokenForAWiderScope() {
        logbird.answer(201, "{\"token\":\"lbv1.p.m\",\"expiresAt\":\"2026-12-23T10:15:00.000Z\",\"scope\":{\"tenantId\":\"azure-hotels\"}}");
        assertEquals("scope_mismatch", assertThrows(LogbirdException.class, () -> reader.mintToken(SCOPE, Duration.ofMinutes(5))).code());
    }

    @Test
    void readsAPageWithTheTokenAndNeverTheKey() {
        logbird.answer(200, """
                {"data":[{"id":"e1","projectId":"p","timestamp":"2026-12-23T10:00:00.000Z","receivedAt":"2026-12-23T10:00:01.000Z",
                 "environment":"test","action":"booking.confirmed","category":"booking","outcome":"success","severity":"info","description":"",
                 "actor":{"type":"user","id":"usr_lina","name":"Lina","email":""},"impersonator":null,"executor":null,
                 "tenant":{"id":"azure-hotels","name":""},"source":null,"targets":[{"type":"booking","id":"b-1","name":""}],
                 "changes":[{"field":"status","before":"held","after":"confirmed","record":{"type":"booking","id":"b-1","version":"2"}}],
                 "context":{"operationId":"op","parentEventId":"","requestId":"","traceId":"","ip":"","userAgent":""},
                 "attributes":{},"conformance":80,"schemaVersion":"1","sdk":"java"}],"nextCursor":"c/2=","total":10001,"tookMs":1}""");
        HistoryPage page = reader.history(TOKEN, HistoryQuery.all().q("action:\"booking.confirmed\" & x").cursor("c/1=").limit(10));
        StoredEvent event = page.events().get(0);
        assertEquals("usr_lina", event.actor().id());
        assertEquals("2", event.changes().get(0).record().version());
        assertNull(event.changes().get(0).beforeKind());
        assertEquals("c/2=", page.nextCursor());
        assertFalse(page.totalExact());
        StubLogbird.Request request = logbird.requests.get(0);
        assertEquals("/v1/events?from=1900-01-01T00:00:00Z&to=2299-12-31T23:59:59.999Z&limit=10&order=desc"
                + "&q=action%3A%22booking.confirmed%22+%26+x&cursor=c%2F1%3D", request.path());
        assertEquals(List.of("Bearer lbv1.p.m"), request.headers().get("Authorization"));
    }

    @Test
    void aFailedReadIsAnErrorAndNotAnEmptyHistory() {
        logbird.answer(429, "{\"error\":{\"code\":\"rate_limited\"}}", Map.of("Retry-After", "3"));
        LogbirdException limited = assertThrows(LogbirdException.class, () -> reader.history(TOKEN, HistoryQuery.all()));
        assertEquals("rate_limited", limited.code());
        assertEquals(Optional.of(Duration.ofSeconds(3)), limited.retryAfter());
        for (String body : List.of("<html>", "{}", "{\"data\":[{\"timestamp\":\"guest secret\"}]}")) {
            logbird.answer(200, body);
            LogbirdException invalid = assertThrows(LogbirdException.class, () -> reader.history(TOKEN, HistoryQuery.all()));
            assertEquals("response_invalid", invalid.code());
            assertNull(invalid.getCause());
        }
        logbird.dropConnection();
        assertEquals("request_failed", assertThrows(LogbirdException.class, () -> reader.history(TOKEN, HistoryQuery.all())).code());
        assertTrue(logbird.requests.size() >= 5);
    }
}
