package com.joodlab.logbird;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Queue;

/** Answers with scripted responses, in order, and keeps the requests. */
final class StubLogbird implements AutoCloseable {
    record Request(String path, Map<String, List<String>> headers, String body) {}

    private record Response(int status, String body, Map<String, String> headers, long delayMs) {}

    final List<Request> requests = new ArrayList<>();
    private final Queue<Response> responses = new ArrayDeque<>();
    private final HttpServer server;

    StubLogbird() throws IOException {
        server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        server.createContext("/", exchange -> {
            String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            requests.add(new Request(exchange.getRequestURI().toString(), exchange.getRequestHeaders(), body));
            Response response = responses.remove();
            // status 0 drops the connection without an answer
            if (response.status() == 0) {
                exchange.close();
                return;
            }
            response.headers().forEach(exchange.getResponseHeaders()::add);
            byte[] bytes = response.body().getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(response.status(), bytes.length == 0 ? -1 : bytes.length);
            try (var out = exchange.getResponseBody()) {
                out.flush();
                Thread.sleep(response.delayMs());
                out.write(bytes);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        });
        server.start();
    }

    StubLogbird answer(int status, String body) {
        return answer(status, body, Map.of());
    }

    StubLogbird answer(int status, String body, Map<String, String> headers) {
        responses.add(new Response(status, body, headers, 0));
        return this;
    }

    StubLogbird dropConnection() {
        return answer(0, "");
    }

    /** Sends the headers at once and the body after a delay. */
    StubLogbird stallBody(long delayMs) {
        responses.add(new Response(202, "{}", Map.of(), delayMs));
        return this;
    }

    LogbirdOptions options(String key) {
        return LogbirdOptions.of(URI.create("http://127.0.0.1:" + server.getAddress().getPort() + "/"), key);
    }

    @Override
    public void close() {
        server.stop(0);
    }
}
