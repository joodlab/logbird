package com.example.bookings.audit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.example.bookings.TestSchema;
import com.joodlab.logbird.AuditEvent;
import com.joodlab.logbird.AuditEvent.Actor;
import com.joodlab.logbird.AuditEvent.Tenant;
import com.joodlab.logbird.Delivery.Delivered;
import com.joodlab.logbird.Delivery.Rejected;
import com.joodlab.logbird.EventPreparer;
import com.joodlab.logbird.HistoryPage;
import com.joodlab.logbird.HistoryQuery;
import com.joodlab.logbird.LogbirdClient;
import com.joodlab.logbird.LogbirdException;
import com.joodlab.logbird.LogbirdReader;
import com.joodlab.logbird.PreparedEvent;
import com.joodlab.logbird.ReadScope;
import com.joodlab.logbird.StoredEvent;
import com.joodlab.logbird.ViewerToken;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Base64;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.SpringBootTest.WebEnvironment;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** The whole path over HTTP: this application, a real Postgres and a real Logbird. Use a disposable Logbird project. */
@SpringBootTest(webEnvironment = WebEnvironment.RANDOM_PORT)
@ActiveProfiles("demo")
@EnabledIfEnvironmentVariable(named = "LOGBIRD_IT_ENDPOINT", matches = ".+")
class LiveLogbirdTest {
    private static final JsonMapper JSON = new JsonMapper();
    private final HttpClient http = HttpClient.newHttpClient();

    @LocalServerPort int port;
    @Value("${logbird.read-key}") String readKey;
    @Autowired JdbcClient db;
    @Autowired OutboxDelivery delivery;
    @Autowired EventPreparer preparer;
    @Autowired LogbirdClient logbird;
    @Autowired LogbirdReader reader;

    @DynamicPropertySource
    static void properties(DynamicPropertyRegistry properties) {
        TestSchema.register(properties);
        properties.add("logbird.endpoint", () -> System.getenv("LOGBIRD_IT_ENDPOINT"));
        properties.add("logbird.ingest-key", () -> System.getenv("LOGBIRD_IT_INGEST_KEY"));
        properties.add("logbird.read-key", () -> System.getenv("LOGBIRD_IT_READ_KEY"));
    }

    @Test
    void aBookingsHistoryArrivesOnceRedactedAndOnlyForItsHotel() throws Exception {
        String azure = call("lina", "POST", "", "{\"room\":\"Sea view\",\"night\":\"2027-03-01\"}", 201).get("id").stringValue();
        String cedar = call("noor", "POST", "", "{\"room\":\"Sea view\",\"night\":\"2027-03-01\"}", 201).get("id").stringValue();
        call("omar", "PUT", "/" + azure + "/door-code", "{\"doorCode\":\"4711\"}", 200);
        call("lina", "POST", "/" + azure + "/confirm", "", 200);
        delivery.deliverDue();
        assertThat(db.sql("SELECT DISTINCT state FROM logbird_outbox").query(String.class).list()).containsExactly("delivered");

        // The answer was lost: the same bytes go out again and are stored once.
        db.sql("UPDATE logbird_outbox SET state = 'pending', available_at = now()").update();
        delivery.deliverDue();
        assertThat(db.sql("SELECT DISTINCT state FROM logbird_outbox").query(String.class).list()).containsExactly("delivered");

        JsonNode history = call("omar", "GET", "/" + azure + "/history", "", 200);
        assertThat(history.get("events").valueStream().map(e -> e.get("action").stringValue()))
                .containsExactly("booking.confirmed", "booking.door_code_changed", "booking.held");
        assertThat(history.get("events").valueStream().map(e -> e.get("actor").stringValue()))
                .containsExactly("Lina Haddad", "Omar Nasser", "Lina Haddad");
        assertThat(history.toString()).doesNotContain("4711").contains("[redacted]");
        assertThat(call("noor", "GET", "/" + cedar + "/history", "", 200).get("events").size()).isEqualTo(1);
        call("noor", "GET", "/" + azure + "/history", "", 404);
        call("omar", "GET", "/" + azure + "/history?cursor=forged", "", 400);
    }

    @Test
    void logbirdItselfKeepsHotelsApartEvenForTheSameRecordId() {
        String record = UUID.randomUUID().toString();
        PreparedEvent azure = event(record, "azure-hotels");
        PreparedEvent cedar = event(record, "cedar-inn");
        assertThat(logbird.deliver(List.of(azure, cedar)).outcomes()).hasOnlyElementsOfType(Delivered.class);

        HistoryPage page = reader.history(token("azure-hotels", record), HistoryQuery.all().q("tenant:cedar-inn OR tenant:azure-hotels"));
        assertThat(page.events()).extracting(StoredEvent::id).containsExactly(azure.id());
        assertThat(page.total()).isEqualTo(1);
        assertThat(reader.history(token("no-such-hotel", record), HistoryQuery.all()).events()).isEmpty();

        // A cursor of one hotel does not work for another.
        PreparedEvent more = event(record, "azure-hotels");
        logbird.deliver(List.of(more));
        String cursor = reader.history(token("azure-hotels", record), HistoryQuery.all().limit(1)).nextCursor();
        assertThat(cursor).isNotNull();
        assertThat(reader.history(token("azure-hotels", record), HistoryQuery.all().limit(1).cursor(cursor)).events()).hasSize(1);
        assertThatThrownBy(() -> reader.history(token("cedar-inn", record), HistoryQuery.all().limit(1).cursor(cursor)))
                .isInstanceOfSatisfying(LogbirdException.class, e -> assertThat(e.status()).isEqualTo(422));
    }

    @Test
    void aReusedIdWithOtherContentIsRejectedAndItsSiblingStored() throws Exception {
        String record = UUID.randomUUID().toString();
        PreparedEvent original = event(record, "azure-hotels");
        logbird.deliver(List.of(original));
        PreparedEvent changed = new PreparedEvent(original.id(), original.body().replace("booking.checked", "booking.altered"));
        PreparedEvent sibling = event(record, "azure-hotels");
        assertThat(logbird.deliver(List.of(changed, sibling)).outcomes())
                .containsExactly(new Rejected("duplicate_id_conflict"), new Delivered(List.of()));

        // The original payload keeps the attribution of each change, whatever the server version returns on the change.
        HttpRequest detail = HttpRequest.newBuilder(URI.create(System.getenv("LOGBIRD_IT_ENDPOINT") + "/v1/events/" + original.id()))
                .header("Authorization", "Bearer " + readKey).build();
        JsonNode payload = JSON.readTree(http.send(detail, HttpResponse.BodyHandlers.ofString()).body()).get("payload");
        assertThat(payload).isEqualTo(JSON.readTree(original.body()));
        assertThat(payload.at("/changes/0/record/version").intValue()).isEqualTo(3);
        assertThat(payload.at("/changes/0/commit/state").stringValue()).isEqualTo("unknown");
    }

    private ViewerToken token(String tenant, String record) {
        return reader.mintToken(ReadScope.tenant(tenant).target("booking", record), Duration.ofMinutes(1));
    }

    private PreparedEvent event(String record, String tenant) {
        return preparer.prepare(AuditEvent.builder("booking.checked")
                .actor(Actor.system("nightly-check"))
                .tenant(new Tenant(tenant, null))
                .target("booking", record)
                .change(AuditEvent.Change.of("status", null, "ok \u00e9").record("booking", record, 3).commit("unknown", null))
                .build());
    }

    private JsonNode call(String user, String method, String path, String body, int status) throws Exception {
        String login = Base64.getEncoder().encodeToString((user + ":test-password").getBytes(StandardCharsets.UTF_8));
        HttpResponse<String> response = http.send(
                HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/api/bookings" + path))
                        .header("Authorization", "Basic " + login)
                        .header("Content-Type", "application/json")
                        .method(method, HttpRequest.BodyPublishers.ofString(body))
                        .build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).isEqualTo(status);
        return JSON.readTree(response.body());
    }
}
