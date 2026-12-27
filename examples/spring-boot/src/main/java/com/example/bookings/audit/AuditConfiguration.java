package com.example.bookings.audit;

import com.joodlab.logbird.EventPreparer;
import com.joodlab.logbird.LogbirdClient;
import com.joodlab.logbird.LogbirdOptions;
import com.joodlab.logbird.LogbirdReader;
import com.joodlab.logbird.Redaction;
import java.net.URI;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
class AuditConfiguration {
    @Bean
    EventPreparer eventPreparer(@Value("${logbird.redact-keys}") String[] redactKeys) {
        return new EventPreparer(Redaction.defaults().alsoKeys(redactKeys));
    }

    @Bean
    LogbirdClient logbirdClient(
            @Value("${logbird.endpoint}") URI endpoint,
            @Value("${logbird.ingest-key}") String ingestKey,
            @Value("${logbird.outbox.request-timeout}") Duration timeout) {
        return new LogbirdClient(LogbirdOptions.of(endpoint, ingestKey).timeout(timeout));
    }

    @Bean
    LogbirdReader logbirdReader(@Value("${logbird.endpoint}") URI endpoint, @Value("${logbird.read-key}") String readKey) {
        // Someone is waiting for this answer.
        return new LogbirdReader(LogbirdOptions.of(endpoint, readKey).timeout(Duration.ofSeconds(5)));
    }
}
