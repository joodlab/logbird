package com.joodlab.logbird;

import java.time.Instant;

/** A short-lived credential for one {@link ReadScope}. You may reuse it until it expires. Never put it in a URL. */
public record ViewerToken(String token, Instant expiresAt, ReadScope scope) {
    /** Leaves the token out. */
    @Override
    public String toString() {
        return "ViewerToken[expiresAt=" + expiresAt + "]";
    }
}
