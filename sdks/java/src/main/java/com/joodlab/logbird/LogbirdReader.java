package com.joodlab.logbird;

import java.net.URLEncoder;
import java.net.http.HttpRequest;
import java.net.http.HttpRequest.BodyPublishers;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Map;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;

/**
 * Reads history through a scope that Logbird enforces. It has no unscoped read, so forgetting the scope is not possible.
 * Thread-safe.
 */
public final class LogbirdReader {
    private static final int MAX_ANSWER_BYTES = 64 * 1024 * 1024;

    private final Transport transport;

    /** @param options with a read key */
    public LogbirdReader(LogbirdOptions options) {
        transport = new Transport(options);
    }

    /**
     * Mints a token for one scope.
     *
     * @param lifetime 1 minute to 1 hour
     * @throws LogbirdException when Logbird refuses, cannot be reached or answers with another scope
     */
    public ViewerToken mintToken(ReadScope scope, Duration lifetime) {
        String body = Transport.JSON.writeValueAsString(Map.of("scope", scope, "ttlSeconds", lifetime.toSeconds()));
        ViewerToken token = read(
                transport.request("/v1/viewer-tokens", transport.apiKey())
                        .header("Content-Type", "application/json")
                        .POST(BodyPublishers.ofString(body)),
                ViewerToken.class);
        if (token.token() == null || token.expiresAt() == null || !scope.equals(token.scope()))
            throw new LogbirdException("scope_mismatch", "Logbird returned a token for another scope");
        return token;
    }

    /**
     * Reads one page inside the token's scope.
     *
     * @throws LogbirdException when the history cannot be read. Never treat that as an empty history.
     */
    public HistoryPage history(ViewerToken token, HistoryQuery query) {
        StringBuilder path = new StringBuilder("/v1/events?from=").append(query.from())
                .append("&to=").append(query.to())
                .append("&limit=").append(query.limit())
                .append("&order=").append(query.ascending() ? "asc" : "desc");
        if (query.q() != null) path.append("&q=").append(encode(query.q()));
        if (query.cursor() != null) path.append("&cursor=").append(encode(query.cursor()));
        return read(transport.request(path.toString(), token.token()).GET(), HistoryPage.class);
    }

    private <T> T read(HttpRequest.Builder request, Class<T> type) {
        Transport.Answer answer;
        try {
            answer = transport.send(request, MAX_ANSWER_BYTES);
        } catch (Transport.Failed e) {
            throw new LogbirdException(e.code, "Logbird could not be read: " + e.code);
        }
        int status = answer.status();
        JsonNode json = answer.json();
        if (status < 200 || status >= 300) {
            String code = json.path("error").path("code").asString("http_error");
            throw new LogbirdException(code, "Logbird refused the read: " + status + " " + code, status, answer.retryAfter());
        }
        try {
            if (json.isObject()) return Transport.JSON.treeToValue(json, type);
        } catch (JacksonException e) {
            // Reported below. The cause can quote event content, so it is not attached.
        }
        throw new LogbirdException("response_invalid", "Logbird's answer could not be understood", status, null);
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
    }
}
