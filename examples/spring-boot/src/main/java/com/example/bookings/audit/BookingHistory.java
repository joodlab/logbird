package com.example.bookings.audit;

import com.joodlab.logbird.HistoryPage;
import com.joodlab.logbird.HistoryQuery;
import com.joodlab.logbird.LogbirdException;
import com.joodlab.logbird.LogbirdReader;
import com.joodlab.logbird.ReadScope;
import com.joodlab.logbird.ReadScope.Mask;
import com.joodlab.logbird.StoredEvent;
import com.joodlab.logbird.ViewerToken;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

/** A booking's history for the hotel's own staff, read through a scope that Logbird enforces. */
@Component
public class BookingHistory {
    public record Page(List<Entry> events, String nextCursor) {}

    /** Only what the page shows. */
    public record Entry(String id, Instant at, String action, String outcome, String actor, List<FieldChange> changes) {}

    public record FieldChange(String field, String before, String after) {}

    private static final Logger LOG = LoggerFactory.getLogger(BookingHistory.class);

    private final LogbirdReader logbird;

    BookingHistory(LogbirdReader logbird) {
        this.logbird = logbird;
    }

    /** @param tenantId of the signed-in person, who may see this booking */
    public Page read(String tenantId, UUID bookingId, String cursor) {
        ReadScope scope = ReadScope.tenant(tenantId)
                .target("booking", bookingId.toString())
                .mask(Mask.IP, Mask.USER_AGENT, Mask.ACTOR_EMAIL);
        try {
            ViewerToken token = logbird.mintToken(scope, Duration.ofMinutes(1));
            HistoryPage page = logbird.history(token, HistoryQuery.all().cursor(cursor));
            return new Page(page.events().stream().map(BookingHistory::entry).toList(), page.nextCursor());
        } catch (LogbirdException e) {
            if (e.status() == 422 && cursor != null) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "The cursor is not valid here");
            LOG.warn("Booking history could not be read ({}, status {})", e.code(), e.status());
            // Not an empty list: that would say nothing ever happened.
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "The history is not available right now");
        }
    }

    private static Entry entry(StoredEvent event) {
        return new Entry(
                event.id(),
                event.timestamp(),
                event.action(),
                event.outcome(),
                event.actor() == null ? null : event.actor().name(),
                event.changes().stream().map(c -> new FieldChange(c.field(), c.before(), c.after())).toList());
    }
}
