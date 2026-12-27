package com.example.bookings.audit;

import com.joodlab.logbird.Delivery;
import com.joodlab.logbird.Delivery.Delivered;
import com.joodlab.logbird.Delivery.Outcome;
import com.joodlab.logbird.Delivery.Problem;
import com.joodlab.logbird.Delivery.Rejected;
import com.joodlab.logbird.LogbirdClient;
import com.joodlab.logbird.PreparedEvent;
import java.time.Duration;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ThreadLocalRandom;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** Events waiting for Logbird, in the same database as the business data. */
@Repository
class Outbox {
    record Claimed(long seq, String id, String body, int attempts) {
        PreparedEvent event() {
            return new PreparedEvent(id, body);
        }
    }

    record Batch(String lease, List<Claimed> events) {}

    private static final int BATCH_EVENTS = 100;
    private static final Duration MAX_BACKOFF = Duration.ofMinutes(5);

    private final JdbcClient db;
    private final Duration lease;

    Outbox(
            JdbcClient db,
            @Value("${logbird.outbox.lease}") Duration lease,
            @Value("${logbird.outbox.request-timeout}") Duration requestTimeout) {
        if (lease.compareTo(requestTimeout) <= 0) throw new IllegalArgumentException("logbird.outbox.lease must exceed logbird.outbox.request-timeout");
        this.db = db;
        this.lease = lease;
    }

    /** Fails without an open transaction. A repeated id fails too, and takes the business write back with it. */
    @Transactional(propagation = Propagation.MANDATORY)
    public void add(PreparedEvent event) {
        db.sql("INSERT INTO logbird_outbox (id, body) VALUES (?, ?)").params(event.id(), event.body()).update();
    }

    /**
     * Leases the due events that fit one request. SKIP LOCKED keeps instances apart. An event that was in three failed
     * requests, the last one refused in a way one event can cause, is sent alone, so it cannot hold back the others.
     */
    @Transactional
    public Batch claim() {
        String token = UUID.randomUUID().toString();
        List<Claimed> events = db.sql("""
                        WITH due AS (
                          SELECT seq, available_at,
                            CASE WHEN attempts >= 3 AND last_status IN (400, 403, 413, 422, 500) THEN :max ELSE octet_length(body) + 1 END AS bytes
                          FROM logbird_outbox
                          WHERE state = 'pending' AND available_at <= now()
                          ORDER BY available_at, seq LIMIT :events FOR UPDATE SKIP LOCKED
                        ), sized AS (
                          SELECT seq, sum(bytes) OVER (ORDER BY available_at, seq) AS total FROM due
                        )
                        UPDATE logbird_outbox o
                        SET lease_token = :token, available_at = now() + :lease * interval '1 millisecond', attempts = attempts + 1
                        FROM sized WHERE o.seq = sized.seq AND sized.total <= :max
                        RETURNING o.seq, o.id, o.body, o.attempts""")
                .param("max", LogbirdClient.MAX_BATCH_BYTES)
                .param("events", BATCH_EVENTS)
                .param("token", token)
                .param("lease", lease.toMillis())
                .query(Claimed.class)
                .list();
        return new Batch(token, events);
    }

    /**
     * Stores what Logbird answered. A receipt counts even when the lease has expired meanwhile; anything else counts only
     * while the lease is still ours.
     */
    @Transactional
    public void settle(Batch batch, Delivery delivery) {
        for (int i = 0; i < batch.events().size(); i++) {
            Claimed event = batch.events().get(i);
            Outcome outcome = delivery.outcomes().get(i);
            if (outcome instanceof Delivered delivered)
                db.sql("""
                                UPDATE logbird_outbox SET state = 'delivered', lease_token = NULL, settled_at = now(), last_error = NULL,
                                  last_status = NULL, reject_code = NULL, warnings = ?
                                WHERE seq = ? AND state <> 'delivered'""")
                        .params(delivered.warnings().isEmpty() ? null : String.join(",", delivered.warnings()), event.seq())
                        .update();
            else if (outcome instanceof Rejected rejected)
                db.sql("""
                                UPDATE logbird_outbox SET state = 'rejected', lease_token = NULL, settled_at = now(), reject_code = ?
                                WHERE seq = ? AND state = 'pending' AND lease_token = ?""")
                        .params(rejected.code(), event.seq(), batch.lease())
                        .update();
            else {
                Problem problem = delivery.problem().orElseThrow();
                db.sql("""
                                UPDATE logbird_outbox SET lease_token = NULL, last_error = ?, last_status = ?,
                                  available_at = now() + ? * interval '1 millisecond'
                                WHERE seq = ? AND state = 'pending' AND lease_token = ?""")
                        .params(problem.code(), problem.status(), delay(event.attempts(), delivery).toMillis(), event.seq(), batch.lease())
                        .update();
            }
        }
    }

    /** Logbird's Retry-After, or 1 second doubling to 5 minutes. Up to a quarter more, so instances spread out. */
    private static Duration delay(int attempts, Delivery delivery) {
        Duration wait = delivery.retryAfter().orElseGet(() -> Duration.ofSeconds(1L << Math.min(attempts - 1, 9)));
        if (wait.compareTo(MAX_BACKOFF) > 0) wait = MAX_BACKOFF;
        return wait.plusMillis(ThreadLocalRandom.current().nextLong(wait.toMillis() / 4 + 1));
    }
}
