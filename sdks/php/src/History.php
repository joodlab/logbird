<?php

declare(strict_types=1);

namespace Logbird;

use DateTimeInterface;
use SensitiveParameter;
use stdClass;

/**
 * Reads one tenant's history on the server. Every read uses a short-lived viewer token for that tenant, so Logbird
 * itself applies the limits. Keep the key and this object on the server, and check that the user may see the record
 * before you create it.
 */
final class History
{
    public const MASKS = ['ip', 'user_agent', 'actor_email'];

    private const TOKEN_SECONDS = 60;

    /** @var array<string, mixed> */
    private readonly array $scope;

    private readonly Http $http;

    private ?string $token = null;

    private float $tokenUsedUntil = 0;

    /**
     * @param  string  $readKey  A project read key, or a read key scoped to this tenant.
     * @param  array{type: string, id: string}|null  $target  Limits the history to one record.
     * @param  list<string>  $mask  Fields to hide. Any mask also hides the original document.
     */
    public function __construct(
        string $endpoint,
        #[SensitiveParameter] string $readKey,
        string $tenantId,
        ?array $target = null,
        array $mask = self::MASKS,
        int $timeoutMs = 10_000,
        bool $allowInsecureHttp = false,
    ) {
        if (trim($tenantId) === '' || ($target !== null && (trim($target['type']) === '' || trim($target['id']) === ''))) {
            throw new LogbirdException('scope_invalid', 'A history needs a tenant id, and a target needs a type and an id.');
        }
        $this->scope = array_filter(['tenantId' => $tenantId, 'target' => $target, 'mask' => $mask]);
        $this->http = new Http($endpoint, $readKey, $timeoutMs, $allowInsecureHttp);
    }

    /**
     * One page of events.
     *
     * @param  DateTimeInterface  $from  Where the history starts. Without it Logbird would return only the last 24 hours.
     * @param  string|null  $cursor  `nextCursor` of the previous page. It works only for the same tenant and target.
     *
     * @throws LogbirdException `history_query_invalid` for a cursor or limit Logbird refuses, otherwise
     *                          `history_unavailable`. A failed read is never an empty page.
     */
    public function page(DateTimeInterface $from, ?DateTimeInterface $to = null, ?string $cursor = null, int $limit = 50, bool $oldestFirst = false): HistoryPage
    {
        $answer = $this->http->send('GET', '/v1/events?'.http_build_query(array_filter([
            'q' => 'timestamp:*',
            'from' => EventPreparer::time($from),
            'to' => $to === null ? null : EventPreparer::time($to),
            'cursor' => $cursor,
            'limit' => $limit,
            'order' => $oldestFirst ? 'asc' : 'desc',
        ], fn (mixed $value): bool => $value !== null)), token: $this->token());
        if (in_array($answer->status, [400, 422], true)) {
            throw new LogbirdException('history_query_invalid', 'Logbird refused the cursor, limit or time range.', $answer->status, $answer->errorCode());
        }
        $page = self::accepted($answer, 200);
        $events = $page->data ?? null;
        $next = $page->nextCursor ?? null;
        if (! is_array($events) || ! ($next === null || is_string($next))) {
            throw new LogbirdException('history_unavailable', 'Logbird sent an answer that is not a history page.');
        }

        /** @var list<stdClass> $events */
        return new HistoryPage($events, $next);
    }

    /**
     * One event with `event`, its causes in `parents`, `childCount` and `operationSize`. Null when this tenant and
     * target have no such event.
     */
    public function event(string $id): ?stdClass
    {
        $answer = $this->http->send('GET', '/v1/events/'.rawurlencode($id), token: $this->token());

        return $answer->status === 404 ? null : self::accepted($answer, 200);
    }

    private function token(): string
    {
        if ($this->token === null || microtime(true) >= $this->tokenUsedUntil) {
            $body = json_encode(['scope' => $this->scope, 'ttlSeconds' => self::TOKEN_SECONDS], JSON_THROW_ON_ERROR);
            $token = self::accepted($this->http->send('POST', '/v1/viewer-tokens', $body), 201)->token ?? null;
            if (! is_string($token)) {
                throw new LogbirdException('history_unavailable', 'Logbird sent an answer without a viewer token.');
            }
            $this->token = $token;
            $this->tokenUsedUntil = microtime(true) + self::TOKEN_SECONDS / 2;
        }

        return $this->token;
    }

    private static function accepted(HttpAnswer $answer, int $status): stdClass
    {
        $body = $answer->status === $status ? $answer->object() : null;
        if ($body === null) {
            throw new LogbirdException('history_unavailable', "Logbird refused the read with HTTP $answer->status.", $answer->status, $answer->errorCode());
        }

        return $body;
    }
}
