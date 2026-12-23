<?php

declare(strict_types=1);

namespace Logbird;

use SensitiveParameter;

/** Sends prepared events. It does not queue or retry: the caller keeps the events until an outcome settles them. */
final readonly class Client
{
    /** Logbird's limit for one request. */
    public const MAX_REQUEST_BYTES = 5 * 1024 * 1024;

    public const MAX_REQUEST_EVENTS = 1000;

    private Http $http;

    public function __construct(string $endpoint, #[SensitiveParameter] string $ingestKey, int $timeoutMs = 30_000, bool $allowInsecureHttp = false)
    {
        $this->http = new Http($endpoint, $ingestKey, $timeoutMs, $allowInsecureHttp);
    }

    /**
     * Sends the events in one request, once. A delivery failure is an outcome, not an exception.
     *
     * @param  list<PreparedEvent>  $events
     */
    public function deliver(array $events): Attempt
    {
        $ids = array_column($events, 'id');
        try {
            // The bodies are joined as text, so each one keeps its exact bytes.
            $answer = $this->http->send('POST', '/v1/events', '{"events":['.implode(',', array_column($events, 'body')).']}', ['Logbird-Retry: subset']);
        } catch (LogbirdException $failure) {
            return new Attempt(array_fill(0, count($ids), new Outcome(EventState::Pending)), $failure, null);
        }
        $answered = ($answer->status >= 200 && $answer->status < 300) || $answer->status === 503;
        $outcomes = $answered ? Receipt::outcomes($answer, $ids) : array_fill(0, count($ids), new Outcome(EventState::Pending));
        $settled = array_filter($outcomes, fn (Outcome $outcome): bool => $outcome->state === EventState::Pending) === [];

        return new Attempt($outcomes, $settled ? null : new LogbirdException(
            $answered && $answer->status !== 503 ? 'answer_incomplete' : 'http_error',
            "Logbird answered with HTTP $answer->status and did not settle every event.",
            $answer->status,
            $answer->errorCode(),
        ), $answer->retryAfterSeconds);
    }
}
