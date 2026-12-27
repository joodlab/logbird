package com.joodlab.logbird;

import java.time.Duration;
import java.util.Optional;

/** A refused event or a failed read. Its message never holds event content, keys or tokens. */
public final class LogbirdException extends RuntimeException {
    private static final long serialVersionUID = 1L;

    private final String code;
    private final int status;
    private final Duration retryAfter;

    LogbirdException(String code, String message) {
        this(code, message, 0, null);
    }

    LogbirdException(String code, String message, int status, Duration retryAfter) {
        super(message);
        this.code = code;
        this.status = status;
        this.retryAfter = retryAfter;
    }

    /** A stable code: Logbird's own when it answered with one. */
    public String code() {
        return code;
    }

    /** The HTTP status, or 0 when there was no answer. */
    public int status() {
        return status;
    }

    public Optional<Duration> retryAfter() {
        return Optional.ofNullable(retryAfter);
    }
}
