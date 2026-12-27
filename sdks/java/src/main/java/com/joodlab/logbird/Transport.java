package com.joodlab.logbird;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Flow;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** One bounded HTTP exchange. Follows no redirect and uses no proxy, because both would see the key. */
final class Transport {
    static final String VERSION = "0.1.0-SNAPSHOT";
    static final JsonMapper JSON = new JsonMapper();

    private final HttpClient http = HttpClient.newBuilder()
            .version(HttpClient.Version.HTTP_1_1)
            .followRedirects(HttpClient.Redirect.NEVER)
            .proxy(HttpClient.Builder.NO_PROXY)
            .build();
    private final LogbirdOptions options;

    Transport(LogbirdOptions options) {
        this.options = options;
    }

    /** No usable answer. The code is {@code timeout}, {@code interrupted}, {@code response_too_large} or {@code request_failed} */
    static final class Failed extends Exception {
        private static final long serialVersionUID = 1L;
        final String code;

        Failed(String code) {
            super(code);
            this.code = code;
        }
    }

    record Answer(int status, byte[] body, Duration retryAfter) {
        /** The body as JSON. A missing node when it is not JSON. */
        JsonNode json() {
            try {
                return JSON.readTree(body);
            } catch (JacksonException e) {
                return JSON.missingNode();
            }
        }
    }

    HttpRequest.Builder request(String path, String bearer) {
        return HttpRequest.newBuilder(URI.create(options.endpoint + path)).header("Authorization", "Bearer " + bearer);
    }

    Answer send(HttpRequest.Builder request, int maxBytes) throws Failed {
        CompletableFuture<HttpResponse<byte[]>> exchange =
                http.sendAsync(request.build(), info -> new BoundedBody(maxBytes));
        try {
            // The request's own timeout stops at the headers. This one also bounds the body.
            HttpResponse<byte[]> response = exchange.get(options.timeout.toMillis(), TimeUnit.MILLISECONDS);
            return new Answer(response.statusCode(), response.body(), retryAfter(response));
        } catch (TimeoutException e) {
            exchange.cancel(true);
            throw new Failed("timeout");
        } catch (InterruptedException e) {
            exchange.cancel(true);
            Thread.currentThread().interrupt();
            throw new Failed("interrupted");
        } catch (ExecutionException e) {
            for (Throwable cause = e; cause != null; cause = cause.getCause())
                if (cause instanceof BodyTooLarge) throw new Failed("response_too_large");
            throw new Failed("request_failed");
        }
    }

    String apiKey() {
        return options.apiKey;
    }

    private static Duration retryAfter(HttpResponse<?> response) {
        try {
            return response.headers().firstValue("Retry-After").map(Long::parseLong).filter(s -> s >= 0).map(Duration::ofSeconds).orElse(null);
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private static final class BodyTooLarge extends IOException {
        private static final long serialVersionUID = 1L;
    }

    private static final class BoundedBody implements HttpResponse.BodySubscriber<byte[]> {
        private final CompletableFuture<byte[]> body = new CompletableFuture<>();
        private final ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        private final int max;
        private Flow.Subscription subscription;

        BoundedBody(int max) {
            this.max = max;
        }

        @Override
        public CompletionStage<byte[]> getBody() {
            return body;
        }

        @Override
        public void onSubscribe(Flow.Subscription subscription) {
            this.subscription = subscription;
            subscription.request(Long.MAX_VALUE);
        }

        @Override
        public void onNext(List<ByteBuffer> buffers) {
            for (ByteBuffer buffer : buffers) {
                if (body.isDone()) return;
                if (buffer.remaining() > max - bytes.size()) {
                    subscription.cancel();
                    body.completeExceptionally(new BodyTooLarge());
                    return;
                }
                byte[] chunk = new byte[buffer.remaining()];
                buffer.get(chunk);
                bytes.writeBytes(chunk);
            }
        }

        @Override
        public void onError(Throwable error) {
            body.completeExceptionally(error);
        }

        @Override
        public void onComplete() {
            body.complete(bytes.toByteArray());
        }
    }
}
