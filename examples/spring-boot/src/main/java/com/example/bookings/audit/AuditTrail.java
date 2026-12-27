package com.example.bookings.audit;

import com.example.bookings.Staff;
import com.joodlab.logbird.AuditEvent;
import com.joodlab.logbird.AuditEvent.Actor;
import com.joodlab.logbird.AuditEvent.Executor;
import com.joodlab.logbird.AuditEvent.Tenant;
import com.joodlab.logbird.EventPreparer;
import com.joodlab.logbird.PreparedEvent;
import jakarta.servlet.http.HttpServletRequest;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpHeaders;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.stereotype.Component;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;

/** Completes an event from the authenticated request and stores it in the caller's transaction. */
@Component
public class AuditTrail {
    private static final String OPERATION_ID = AuditTrail.class.getName() + ".operationId";

    private final EventPreparer preparer;
    private final Outbox outbox;
    private final String environment;

    AuditTrail(EventPreparer preparer, Outbox outbox, @Value("${logbird.environment}") String environment) {
        this.preparer = preparer;
        this.outbox = outbox;
        this.environment = environment;
    }

    /**
     * Who acted, and for which hotel, comes from the login and replaces whatever the event says. Throws, and so fails the
     * business transaction, when nobody is signed in, no transaction is open or the event cannot be stored.
     *
     * @return the event id
     */
    public String record(AuditEvent.Builder event) {
        Authentication login = SecurityContextHolder.getContext().getAuthentication();
        if (login == null || !(login.getPrincipal() instanceof Staff staff)) throw new IllegalStateException("An audit event needs a signed-in person");
        HttpServletRequest request = ((ServletRequestAttributes) RequestContextHolder.currentRequestAttributes()).getRequest();
        PreparedEvent prepared = preparer.prepare(event.actor(Actor.user(staff.id(), staff.name()))
                .tenant(new Tenant(staff.tenantId(), staff.tenantName()))
                .executor(Executor.api("bookings-api"))
                .environment(environment)
                .operationId(operationId(request))
                .ip(request.getRemoteAddr())
                .userAgent(request.getHeader(HttpHeaders.USER_AGENT))
                .build());
        outbox.add(prepared);
        return prepared.id();
    }

    /** One per request, shared by every event it records. */
    private static String operationId(HttpServletRequest request) {
        String id = (String) request.getAttribute(OPERATION_ID);
        if (id == null) {
            id = UUID.randomUUID().toString();
            request.setAttribute(OPERATION_ID, id);
        }
        return id;
    }
}
