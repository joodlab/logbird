package com.example.bookings.audit;

import com.joodlab.logbird.Delivery;
import com.joodlab.logbird.Delivery.Delivered;
import com.joodlab.logbird.Delivery.Rejected;
import com.joodlab.logbird.LogbirdClient;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.event.ContextClosedEvent;
import org.springframework.context.event.EventListener;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/** Sends what the outbox holds. Safe to run on every instance at once. */
@Component
class OutboxDelivery {
    private static final Logger LOG = LoggerFactory.getLogger(OutboxDelivery.class);

    private final Outbox outbox;
    private final LogbirdClient logbird;
    private volatile boolean stopping;

    OutboxDelivery(Outbox outbox, LogbirdClient logbird) {
        this.outbox = outbox;
        this.logbird = logbird;
    }

    /** Sends until nothing is due or a request settles nothing. No database transaction is open during a request. */
    @Scheduled(fixedDelayString = "${logbird.outbox.interval}")
    void deliverDue() {
        while (!stopping) {
            Outbox.Batch batch = outbox.claim();
            if (batch.events().isEmpty()) return;
            Delivery delivery = logbird.deliver(batch.events().stream().map(Outbox.Claimed::event).toList());
            outbox.settle(batch, delivery);
            report(batch, delivery);
            if (delivery.outcomes().stream().allMatch(Delivery.Unsettled.class::isInstance)) return;
        }
    }

    @EventListener(ContextClosedEvent.class)
    void stop() {
        stopping = true;
    }

    private static void report(Outbox.Batch batch, Delivery delivery) {
        long delivered = delivery.outcomes().stream().filter(Delivered.class::isInstance).count();
        delivery.problem().ifPresent(problem -> LOG.warn(
                "Logbird confirmed {} of {} events ({}, status {}). The rest stay in the outbox and are retried.",
                delivered, batch.events().size(), problem.code(), problem.status()));
        for (int i = 0; i < batch.events().size(); i++)
            if (delivery.outcomes().get(i) instanceof Rejected rejected)
                LOG.error("Logbird rejected event {} ({}). It is kept and not retried.", batch.events().get(i).id(), rejected.code());
    }
}
