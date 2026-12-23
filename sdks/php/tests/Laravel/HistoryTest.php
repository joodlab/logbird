<?php

declare(strict_types=1);

namespace Logbird\Tests\Laravel;

use Illuminate\Support\Carbon;
use Logbird\Laravel\Facades\Logbird;
use Logbird\LogbirdException;

final class HistoryTest extends TestCase
{
    private const TOKEN = ['status' => 201, 'body' => ['token' => 'lbv1.fictional', 'expiresAt' => '2026-12-23T00:01:00.000Z']];

    private function reason(callable $call): string
    {
        try {
            $call();
        } catch (LogbirdException $error) {
            return $error->reason;
        }

        return 'none';
    }

    public function test_a_read_is_limited_to_the_current_tenant(): void
    {
        $before = count(self::$server->requests());
        self::$server->answer(self::TOKEN, ['status' => 200, 'raw' => '{"data":[{"id":"e1","attributes":{}}],"nextCursor":"c2"}'], ['status' => 404, 'body' => []]);
        $history = Logbird::with(['tenant' => 'acct_acme'], fn () => Logbird::history(['type' => 'invoice', 'id' => '7']));
        $page = $history->page(Carbon::parse('2026-01-01 00:00', 'Europe/Paris'), cursor: 'c1&tenant=x', limit: 20);
        self::assertSame('{"events":[{"id":"e1","attributes":{}}],"nextCursor":"c2"}', json_encode($page));
        self::assertNull($history->event('../projects'));
        [$mint, $list, $detail] = array_slice(self::$server->requests(), $before);
        self::assertSame(['/v1/viewer-tokens', 'Bearer lb_read_fictional'], [$mint['uri'], $mint['key']]);
        self::assertSame(['scope' => ['tenantId' => 'acct_acme', 'target' => ['type' => 'invoice', 'id' => '7'], 'mask' => ['ip', 'user_agent', 'actor_email']], 'ttlSeconds' => 60], json_decode($mint['body'], true));
        parse_str((string) parse_url($list['uri'], PHP_URL_QUERY), $query);
        self::assertSame(['q' => 'timestamp:*', 'from' => '2025-12-31T23:00:00.000Z', 'cursor' => 'c1&tenant=x', 'limit' => '20', 'order' => 'desc'], $query);
        self::assertSame(['Bearer lbv1.fictional', 'Bearer lbv1.fictional', '/v1/events/..%2Fprojects'], [$list['key'], $detail['key'], $detail['uri']]);
    }

    public function test_a_read_without_a_tenant_never_starts(): void
    {
        $before = count(self::$server->requests());
        self::assertSame('tenant_missing', $this->reason(fn () => Logbird::history()));
        self::assertSame('scope_invalid', $this->reason(fn () => Logbird::with(['tenant' => 'acct_acme'], fn () => Logbird::history(['type' => 'invoice', 'id' => '']))));
        self::assertCount($before, self::$server->requests());
    }

    public function test_a_failed_read_is_not_an_empty_history(): void
    {
        $read = fn (array ...$answers): string => $this->reason(function () use ($answers): void {
            self::$server->answer(...$answers);
            Logbird::with(['tenant' => 'acct_acme'], fn () => Logbird::history())->page(now()->subYear());
        });
        self::assertSame('history_unavailable', $read(['status' => 403, 'body' => ['error' => ['code' => 'scope_exceeded']]]));
        self::assertSame('history_unavailable', $read(self::TOKEN, ['status' => 500]));
        self::assertSame('history_unavailable', $read(self::TOKEN, ['status' => 200, 'raw' => '{"events":[]}']));
        self::assertSame('history_query_invalid', $read(self::TOKEN, ['status' => 422]));
    }
}
