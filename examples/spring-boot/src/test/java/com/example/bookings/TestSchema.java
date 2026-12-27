package com.example.bookings;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.Objects;
import java.util.UUID;
import org.springframework.test.context.DynamicPropertyRegistry;

/** A schema of its own for each test class, in the Postgres database of SPRING_DATASOURCE_URL, so tests never touch existing tables. */
public final class TestSchema {
    private TestSchema() {}

    public static void register(DynamicPropertyRegistry properties) {
        String schema = "bookings_test_" + UUID.randomUUID().toString().replace("-", "");
        execute("CREATE SCHEMA " + schema);
        Runtime.getRuntime().addShutdownHook(new Thread(() -> execute("DROP SCHEMA " + schema + " CASCADE")));
        properties.add("spring.datasource.hikari.schema", () -> schema);
        properties.add("demo.password", () -> "test-password");
        // Tests call deliverDue() themselves.
        properties.add("logbird.outbox.interval", () -> "1h");
    }

    private static void execute(String sql) {
        try (Connection connection = DriverManager.getConnection(
                        Objects.requireNonNull(System.getenv("SPRING_DATASOURCE_URL"), "Set SPRING_DATASOURCE_URL to a development Postgres"),
                        System.getenv("SPRING_DATASOURCE_USERNAME"),
                        System.getenv("SPRING_DATASOURCE_PASSWORD"));
                Statement statement = connection.createStatement()) {
            statement.execute(sql);
        } catch (SQLException e) {
            throw new IllegalStateException(e);
        }
    }
}
