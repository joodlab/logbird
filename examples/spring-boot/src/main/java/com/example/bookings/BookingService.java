package com.example.bookings;

import com.example.bookings.audit.AuditTrail;
import com.joodlab.logbird.AuditEvent;
import com.joodlab.logbird.AuditEvent.Change;
import java.time.LocalDate;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

/** Every query names the tenant of the signed-in person. Every write records its event in the same transaction. */
@Service
public class BookingService {
    private static final String COLUMNS = "id, room, night, status, version";

    private final JdbcClient db;
    private final AuditTrail audit;

    BookingService(JdbcClient db, AuditTrail audit) {
        this.db = db;
        this.audit = audit;
    }

    @Transactional
    public Booking hold(Staff staff, String room, LocalDate night) {
        Booking booking = db.sql("INSERT INTO booking (id, tenant_id, room, night, status) VALUES (?, ?, ?, ?, 'held') RETURNING " + COLUMNS)
                .params(UUID.randomUUID(), staff.tenantId(), room, night)
                .query(Booking.class)
                .single();
        audit.record(event("booking.held", booking)
                .change(changed(booking, Change.added("room", room)))
                .change(changed(booking, Change.added("night", night.toString())))
                .change(changed(booking, Change.added("status", "held"))));
        return booking;
    }

    /** Confirming a confirmed booking changes nothing and records nothing. */
    @Transactional
    public Booking confirm(Staff staff, UUID id) {
        Booking before = lock(staff, id);
        if (before.status().equals("confirmed")) return before;
        Booking booking = db.sql("UPDATE booking SET status = 'confirmed', version = version + 1 WHERE id = ? RETURNING " + COLUMNS)
                .param(id)
                .query(Booking.class)
                .single();
        audit.record(event("booking.confirmed", booking).change(changed(booking, Change.of("status", before.status(), booking.status()))));
        return booking;
    }

    @Transactional
    public Booking changeDoorCode(Staff staff, UUID id, String doorCode) {
        lock(staff, id);
        String before = db.sql("SELECT door_code FROM booking WHERE id = ?").param(id).query(String.class).optional().orElse(null);
        Booking booking = db.sql("UPDATE booking SET door_code = ?, version = version + 1 WHERE id = ? RETURNING " + COLUMNS)
                .params(doorCode, id)
                .query(Booking.class)
                .single();
        // `doorCode` is in logbird.redact-keys, so neither value reaches the outbox table.
        audit.record(event("booking.door_code_changed", booking).change(changed(booking, Change.of("doorCode", before, doorCode))));
        return booking;
    }

    @Transactional(readOnly = true)
    public Booking find(Staff staff, UUID id) {
        return select(staff, id, "");
    }

    private Booking lock(Staff staff, UUID id) {
        return select(staff, id, " FOR UPDATE");
    }

    /** Another hotel's booking looks exactly like one that does not exist. */
    private Booking select(Staff staff, UUID id, String suffix) {
        return db.sql("SELECT " + COLUMNS + " FROM booking WHERE id = ? AND tenant_id = ?" + suffix)
                .params(id, staff.tenantId())
                .query(Booking.class)
                .optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    private static AuditEvent.Builder event(String action, Booking booking) {
        return AuditEvent.builder(action).target("booking", booking.id().toString());
    }

    private static Change changed(Booking booking, Change change) {
        return change.record("booking", booking.id().toString(), booking.version());
    }
}
