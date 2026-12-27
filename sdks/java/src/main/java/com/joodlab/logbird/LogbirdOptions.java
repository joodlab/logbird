package com.joodlab.logbird;

import java.net.URI;
import java.time.Duration;
import java.util.Set;

/** Where Logbird is and how to reach it. Holds a key: keep it on the server. */
public final class LogbirdOptions {
    private static final Set<String> LOOPBACK = Set.of("localhost", "127.0.0.1", "[::1]");

    final URI endpoint;
    final String apiKey;
    final Duration timeout;

    private LogbirdOptions(URI endpoint, String apiKey, Duration timeout) {
        this.endpoint = endpoint;
        this.apiKey = apiKey;
        this.timeout = timeout;
    }

    /**
     * @param endpoint the Logbird origin without {@code /v1}. Must be {@code https}, except on the local machine.
     * @param apiKey an ingest key for {@link LogbirdClient}, a read key for {@link LogbirdReader}
     */
    public static LogbirdOptions of(URI endpoint, String apiKey) {
        if (!"https".equals(endpoint.getScheme()) && !(isHttp(endpoint) && LOOPBACK.contains(endpoint.getHost())))
            throw new IllegalArgumentException("The Logbird endpoint must use https");
        return checked(endpoint, apiKey);
    }

    /** Like {@link #of}, and also accepts {@code http} to a host on a private network you trust with the key. */
    public static LogbirdOptions insecure(URI endpoint, String apiKey) {
        if (!"https".equals(endpoint.getScheme()) && !isHttp(endpoint))
            throw new IllegalArgumentException("The Logbird endpoint must use https or http");
        return checked(endpoint, apiKey);
    }

    /** Bounds one whole request, answer included. Defaults to 30 seconds. */
    public LogbirdOptions timeout(Duration timeout) {
        if (timeout.isNegative() || timeout.isZero()) throw new IllegalArgumentException("The timeout must be positive");
        return new LogbirdOptions(endpoint, apiKey, timeout);
    }

    private static LogbirdOptions checked(URI endpoint, String apiKey) {
        if (endpoint.getHost() == null || endpoint.getUserInfo() != null || endpoint.getQuery() != null || endpoint.getFragment() != null)
            throw new IllegalArgumentException("The Logbird endpoint must be an origin, optionally with a path");
        if (apiKey == null || apiKey.isBlank()) throw new IllegalArgumentException("The Logbird key is missing");
        return new LogbirdOptions(URI.create(endpoint.toString().replaceAll("/+$", "")), apiKey, Duration.ofSeconds(30));
    }

    private static boolean isHttp(URI endpoint) {
        return "http".equals(endpoint.getScheme());
    }

    @Override
    public String toString() {
        return "LogbirdOptions[" + endpoint + "]";
    }
}
