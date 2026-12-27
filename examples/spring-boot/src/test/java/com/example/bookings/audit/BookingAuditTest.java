package com.example.bookings.audit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.httpBasic;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.user;

import com.example.bookings.TestSchema;
import com.example.bookings.audit.StubLogbird.Answer;
import com.joodlab.logbird.AuditEvent;
import com.joodlab.logbird.EventPreparer;
import com.joodlab.logbird.LogbirdClient;
import com.joodlab.logbird.PreparedEvent;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.assertj.MockMvcTester;
import org.springframework.test.web.servlet.assertj.MvcTestResult;
import org.springframework.transaction.IllegalTransactionStateException;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** The whole application on a real Postgres. Only Logbird's answers are scripted. */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("demo")
class BookingAuditTest {
    private static final JsonMapper JSON = new JsonMapper();
    private static final StubLogbird LOGBIRD = new StubLogbird();

    @Autowired MockMvcTester http;
    @Autowired JdbcClient db;
    @Autowired TransactionTemplate transaction;
    @Autowired EventPreparer preparer;
    @Autowired Outbox outbox;
    @Autowired OutboxDelivery delivery;
    @Autowired LogbirdClient client;

    @DynamicPropertySource
    static void properties(DynamicPropertyRegistry properties) {
        TestSchema.register(properties);
        properties.add("logbird.endpoint", LOGBIRD::endpoint);
        properties.add("logbird.ingest-key", () -> "test-ingest-key");
        properties.add("logbird.read-key", () -> "test-read-key");
    }

    @BeforeEach
    void emptyTables() {
        db.sql("TRUNCATE booking, logbird_outbox").update();
        LOGBIRD.requests.clear();
        LOGBIRD.handler = request -> new Answer(500, "{}");
    }

    @Test
    void actorAndTenantComeFromTheLoginWhateverTheRequestClaims() {
        MvcTestResult result = http.post().uri("/api/bookings?tenantId=cedar-inn").with(httpBasic("lina", "test-password"))
                .header("X-Tenant-Id", "cedar-inn").header("User-Agent", "Front desk")
                .contentType(MediaType.APPLICATION_JSON)
                .content("{\"room\":\"Garden\",\"night\":\"2027-02-01\",\"tenantId\":\"cedar-inn\",\"actor\":\"usr_noor\"}")
                .exchange();
        assertThat(result).hasStatus(201);
        JsonNode event = bodies().get(0);
        assertThat(event.at("/actor/id").stringValue()).isEqualTo("usr_lina");
        assertThat(event.at("/tenant/id").stringValue()).isEqualTo("azure-hotels");
        assertThat(event.at("/targets/0/id")).isEqualTo(json(result).get("id"));
        assertThat(event.at("/context/userAgent").stringValue()).isEqualTo("Front desk");
        assertThat(event.at("/changes/0/record/version").intValue()).isEqualTo(1);
        assertThat(http.post().uri("/api/bookings").exchange()).hasStatus(401);
        assertThat(http.post().uri("/api/bookings").with(user("someone-without-a-hotel")).exchange()).hasStatus(403);
        assertThat(bodies()).hasSize(1);
    }

    @Test
    void aSecretNeverReachesTheOutbox() {
        String id = hold("lina", "Garden");
        assertThat(changeDoorCode("lina", id, "4711")).hasStatus(200);
        assertThat(changeDoorCode("lina", id, "0815")).hasStatus(200);
        assertThat(db.sql("SELECT door_code FROM booking").query(String.class).single()).isEqualTo("0815");
        assertThat(db.sql("SELECT string_agg(body, '') FROM logbird_outbox").query(String.class).single()).doesNotContain("4711", "0815");
        assertThat(bodies().get(2).at("/changes/0/after").stringValue()).isEqualTo("[redacted]");
    }

    @Test
    void aCommitThatFailsTakesTheEventBackWithTheBooking() {
        String first = hold("lina", "Garden");
        String second = hold("omar", "Garden");
        assertThat(confirm("lina", first)).hasStatus(200);
        // Postgres checks the room at COMMIT, when the second event is already written.
        assertThat(confirm("omar", second)).hasStatus(409);
        assertThat(status(second)).isEqualTo("held");
        assertThat(actions()).containsExactly("booking.held", "booking.held", "booking.confirmed");
        // Confirming again is not a change.
        assertThat(confirm("omar", first)).hasStatus(200);
        assertThat(bodies()).hasSize(3);
    }

    @Test
    void anEventNeedsTheBusinessTransactionAndFailsWithIt() {
        PreparedEvent event = event("booking.imported");
        assertThatThrownBy(() -> outbox.add(event)).isInstanceOf(IllegalTransactionStateException.class);
        String id = hold("lina", "Garden");
        assertThatThrownBy(() -> transaction.executeWithoutResult(tx -> {
            db.sql("UPDATE booking SET status = 'confirmed'").update();
            outbox.add(event);
            outbox.add(event);
        })).isInstanceOf(DuplicateKeyException.class);
        assertThat(status(id)).isEqualTo("held");
        assertThat(bodies()).hasSize(1);
    }

    @Test
    void aPartialAnswerSettlesEachEventAndRetriesTheSameBytes() {
        List<PreparedEvent> events = store("booking.a", "booking.b", "booking.c");
        LOGBIRD.handler = request -> new Answer(503, """
                {"error":{"code":"ingest_pending","message":"","details":{"accepted":1,"ids":["%s"],
                "rejected":[{"index":%d,"reason":"","code":"invalid_event"}],"warnings":[],"indices":[%d],"eventIds":["%s"]}}}"""
                .formatted(events.get(0).id(), index(request, events.get(1)), index(request, events.get(2)), events.get(2).id()));
        delivery.deliverDue();
        assertThat(states()).containsExactly("delivered", "rejected", "pending");

        LOGBIRD.handler = BookingAuditTest::acceptAll;
        makeDue();
        delivery.deliverDue();
        assertThat(states()).containsExactly("delivered", "rejected", "delivered");
        assertThat(LOGBIRD.requests).hasSize(2);
        assertThat(LOGBIRD.requests.get(1).body()).isEqualTo("{\"events\":[" + events.get(2).body() + "]}");
    }

    @Test
    void withoutAnAnswerTheEventStaysAndIsSentAgainUnchanged() {
        store("booking.a");
        LOGBIRD.handler = request -> new Answer(0, "");
        delivery.deliverDue();
        assertThat(db.sql("SELECT state || ' ' || last_error || ' ' || last_status FROM logbird_outbox").query(String.class).single())
                .isEqualTo("pending request_failed 0");
        // Backing off: nothing is due yet.
        delivery.deliverDue();
        assertThat(LOGBIRD.requests).hasSize(1);

        LOGBIRD.handler = BookingAuditTest::acceptAll;
        makeDue();
        delivery.deliverDue();
        assertThat(states()).containsExactly("delivered");
        assertThat(LOGBIRD.requests.get(1).body()).isEqualTo(LOGBIRD.requests.get(0).body());
    }

    @Test
    void aCrashedInstanceLosesItsLeaseButNotAReceipt() {
        store("booking.a", "booking.b");
        Outbox.Batch crashed = outbox.claim();
        assertThat(crashed.events()).hasSize(2);
        assertThat(outbox.claim().events()).isEmpty();
        makeDue();
        Outbox.Batch second = outbox.claim();
        assertThat(second.events()).extracting(Outbox.Claimed::attempts).containsOnly(2);

        // The first instance was only slow. Its failure no longer counts; its receipt does.
        LOGBIRD.handler = request -> new Answer(0, "");
        outbox.settle(crashed, client.deliver(crashed.events().stream().map(Outbox.Claimed::event).toList()));
        assertThat(db.sql("SELECT count(*) FROM logbird_outbox WHERE lease_token = ?").param(second.lease()).query(Integer.class).single()).isEqualTo(2);
        LOGBIRD.handler = BookingAuditTest::acceptAll;
        outbox.settle(crashed, client.deliver(crashed.events().stream().map(Outbox.Claimed::event).toList()));
        assertThat(states()).containsExactly("delivered", "delivered");
    }

    @Test
    void oneEventThatBreaksEveryRequestDoesNotHoldBackTheOthers() {
        List<PreparedEvent> events = store("booking.bad", "booking.good");
        LOGBIRD.handler = request -> request.body().contains(events.get(0).id()) ? new Answer(500, "{}") : acceptAll(request);
        for (int attempt = 0; attempt < 3; attempt++) {
            makeDue();
            delivery.deliverDue();
        }
        assertThat(states()).containsExactly("pending", "pending");
        // From the fourth attempt each goes alone: the first fails and backs off, the second gets through.
        makeDue();
        delivery.deliverDue();
        delivery.deliverDue();
        assertThat(states()).containsExactly("pending", "delivered");
    }

    @Test
    void historyIsReadInTheScopeOfTheSignedInPersonsHotelAndThisBooking() {
        String id = hold("lina", "Garden");
        LOGBIRD.handler = request -> request.method().equals("POST")
                ? new Answer(201, "{\"token\":\"lbv1.t\",\"expiresAt\":\"2099-01-01T00:00:00.000Z\",\"scope\":" + JSON.readTree(request.body()).get("scope") + "}")
                : new Answer(200, "{\"data\":[],\"nextCursor\":null,\"total\":0,\"tookMs\":1}");
        assertThat(history("omar", id)).hasStatus(200);
        JsonNode scope = JSON.readTree(LOGBIRD.requests.get(0).body()).get("scope");
        assertThat(scope.get("tenantId").stringValue()).isEqualTo("azure-hotels");
        assertThat(scope.get("target").toString()).isEqualTo("{\"type\":\"booking\",\"id\":\"" + id + "\"}");
        assertThat(LOGBIRD.requests.get(1).authorization()).isEqualTo("Bearer lbv1.t");

        LOGBIRD.requests.clear();
        assertThat(history("noor", id)).hasStatus(404);
        assertThat(confirm("noor", id)).hasStatus(404);
        assertThat(changeDoorCode("noor", id, "1")).hasStatus(404);
        assertThat(LOGBIRD.requests).isEmpty();
        assertThat(bodies()).hasSize(1);

        LOGBIRD.handler = request -> new Answer(0, "");
        assertThat(history("omar", id)).hasStatus(503);
    }

    private String hold(String user, String room) {
        MvcTestResult result = http.post().uri("/api/bookings").with(httpBasic(user, "test-password"))
                .contentType(MediaType.APPLICATION_JSON).content("{\"room\":\"" + room + "\",\"night\":\"2027-02-01\"}").exchange();
        assertThat(result).hasStatus(201);
        return json(result).get("id").stringValue();
    }

    private MvcTestResult confirm(String user, String id) {
        return http.post().uri("/api/bookings/{id}/confirm", id).with(httpBasic(user, "test-password")).exchange();
    }

    private MvcTestResult changeDoorCode(String user, String id, String code) {
        return http.put().uri("/api/bookings/{id}/door-code", id).with(httpBasic(user, "test-password"))
                .contentType(MediaType.APPLICATION_JSON).content("{\"doorCode\":\"" + code + "\"}").exchange();
    }

    private MvcTestResult history(String user, String id) {
        return http.get().uri("/api/bookings/{id}/history", id).with(httpBasic(user, "test-password")).exchange();
    }

    private PreparedEvent event(String action) {
        return preparer.prepare(AuditEvent.builder(action).build());
    }

    private List<PreparedEvent> store(String... actions) {
        List<PreparedEvent> events = new ArrayList<>();
        for (String action : actions) events.add(event(action));
        transaction.executeWithoutResult(tx -> events.forEach(outbox::add));
        return events;
    }

    private void makeDue() {
        db.sql("UPDATE logbird_outbox SET available_at = now() WHERE state = 'pending'").update();
    }

    private String status(String id) {
        return db.sql("SELECT status FROM booking WHERE id = ?").param(UUID.fromString(id)).query(String.class).single();
    }

    private List<String> states() {
        return db.sql("SELECT state FROM logbird_outbox ORDER BY seq").query(String.class).list();
    }

    private List<String> actions() {
        return bodies().stream().map(body -> body.get("action").stringValue()).toList();
    }

    private List<JsonNode> bodies() {
        return db.sql("SELECT body FROM logbird_outbox ORDER BY seq").query(String.class).list().stream().map(JSON::readTree).toList();
    }

    private static JsonNode json(MvcTestResult result) {
        return JSON.readTree(result.getResponse().getContentAsByteArray());
    }

    private static int index(StubLogbird.Request request, PreparedEvent event) {
        return ids(request).indexOf(event.id());
    }

    private static List<String> ids(StubLogbird.Request request) {
        List<String> ids = new ArrayList<>();
        for (JsonNode event : JSON.readTree(request.body()).get("events")) ids.add(event.get("id").stringValue());
        return ids;
    }

    private static Answer acceptAll(StubLogbird.Request request) {
        List<String> ids = ids(request);
        return new Answer(202, JSON.writeValueAsString(Map.of("accepted", ids.size(), "ids", ids, "rejected", List.of(), "warnings", List.of())));
    }
}
