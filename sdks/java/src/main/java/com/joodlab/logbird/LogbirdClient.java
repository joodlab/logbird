package com.joodlab.logbird;

import com.joodlab.logbird.Delivery.Outcome;
import com.joodlab.logbird.Delivery.Problem;
import com.joodlab.logbird.Delivery.Unsettled;
import java.net.http.HttpRequest.BodyPublishers;
import java.util.List;
import java.util.Optional;
import java.util.stream.Collectors;
import tools.jackson.databind.JsonNode;

/**
 * Sends prepared events, once per call. It keeps no queue and never retries: the caller stores the events and decides
 * when to send them again. Thread-safe.
 */
public final class LogbirdClient {
    /** The most events Logbird accepts in one request. */
    public static final int MAX_BATCH_EVENTS = 1000;
    /** The most UTF-8 bytes of event bodies in one request, counting one more byte per event. */
    public static final int MAX_BATCH_BYTES = 5 * 1024 * 1024 - 13;

    private static final int MAX_ANSWER_BYTES = 4 * 1024 * 1024;

    private final Transport transport;

    /** @param options with an ingest key */
    public LogbirdClient(LogbirdOptions options) {
        transport = new Transport(options);
    }

    /**
     * Sends the events in one request and reports what Logbird said about each. A delivery problem is part of the result,
     * never an exception. If the thread is interrupted, its interrupt flag stays set and the events are unsettled.
     */
    public Delivery deliver(List<PreparedEvent> events) {
        if (events.isEmpty() || events.size() > MAX_BATCH_EVENTS)
            throw new IllegalArgumentException("Send 1 to " + MAX_BATCH_EVENTS + " events");
        String body = events.stream().map(PreparedEvent::body).collect(Collectors.joining(",", "{\"events\":[", "]}"));
        Transport.Answer answer;
        try {
            answer = transport.send(
                    transport.request("/v1/events", transport.apiKey())
                            .header("Content-Type", "application/json")
                            .header("X-Logbird-SDK", "java/" + Transport.VERSION)
                            // Asks for a 503 that names the unsettled events instead of a final refusal.
                            .header("Logbird-Retry", "subset")
                            .POST(BodyPublishers.ofString(body)),
                    MAX_ANSWER_BYTES);
        } catch (Transport.Failed e) {
            return delivery(unsettled(events), new Problem(e.code, 0), null);
        }
        int status = answer.status();
        JsonNode json = answer.json();
        if (status == 503) {
            JsonNode error = json.path("error");
            String code = error.path("code").asString("http_error");
            boolean partial = code.equals("ingest_pending") || code.equals("ingest_unavailable");
            List<Outcome> outcomes = partial ? Acknowledgement.read(error.path("details"), events, true) : unsettled(events);
            return delivery(outcomes, new Problem(code, status), answer);
        }
        if (status >= 200 && status < 300)
            return delivery(Acknowledgement.read(json, events, false), new Problem("unacknowledged", status), answer);
        String code = status >= 300 && status < 400 ? "redirect" : json.path("error").path("code").asString("http_error");
        return delivery(unsettled(events), new Problem(code, status), answer);
    }

    private static List<Outcome> unsettled(List<PreparedEvent> events) {
        return events.stream().<Outcome>map(event -> new Unsettled()).toList();
    }

    private static Delivery delivery(List<Outcome> outcomes, Problem problem, Transport.Answer answer) {
        boolean settled = outcomes.stream().noneMatch(Unsettled.class::isInstance);
        return new Delivery(
                outcomes, settled ? Optional.empty() : Optional.of(problem), Optional.ofNullable(answer).map(Transport.Answer::retryAfter));
    }
}
