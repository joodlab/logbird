<?php

declare(strict_types=1);

namespace Logbird\Tests;

use Logbird\Client;
use Logbird\EventPreparer;
use Logbird\LogbirdException;
use Logbird\Outcome;
use Logbird\PreparedEvent;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

final class ClientTest extends TestCase
{
    private static StandIn $server;

    public static function setUpBeforeClass(): void
    {
        self::$server = new StandIn;
    }

    public static function tearDownAfterClass(): void
    {
        self::$server->stop();
    }

    /** @return iterable<string, array{array<string, mixed>, list<string>, ?string}> */
    public static function answers(): iterable
    {
        $pending = fn (array $details): array => ['status' => 503, 'body' => ['error' => ['code' => 'ingest_pending', 'message' => 'm', 'details' => $details]]];
        $all = ['pending', 'pending', 'pending'];
        yield 'all stored' => [[], ['delivered', 'delivered', 'delivered'], null];
        yield 'one rejected' => [['body' => ['accepted' => 2, 'ids' => ['a', 'c'], 'rejected' => [['index' => 1, 'reason' => 'r', 'code' => 'duplicate_id_conflict']]]], ['delivered', 'rejected:duplicate_id_conflict', 'delivered'], null];
        yield 'a warning belongs to its event' => [['body' => ['accepted' => 3, 'ids' => ['a', 'b', 'c'], 'rejected' => [], 'warnings' => [['index' => 2, 'reason' => 'r', 'code' => 'targets_truncated'], ['index' => 2, 'reason' => 'r']]]], ['delivered', 'delivered', 'delivered:targets_truncated,adjusted'], null];
        yield 'an event the server did not check' => [['body' => ['accepted' => 2, 'ids' => ['a', 'b'], 'rejected' => [['index' => 2, 'reason' => 'r', 'code' => 'unverified_after_parse_failure']]]], ['delivered', 'delivered', 'pending'], 'answer_incomplete'];
        yield 'an event the answer leaves out' => [['body' => ['accepted' => 2, 'ids' => ['a', 'b'], 'rejected' => []]], ['delivered', 'delivered', 'pending'], 'answer_incomplete'];
        yield 'an unknown id' => [['body' => ['accepted' => 3, 'ids' => ['a', 'b', 'x'], 'rejected' => []]], $all, 'answer_incomplete'];
        yield 'a wrong count' => [['body' => ['accepted' => 3, 'ids' => ['a', 'b'], 'rejected' => []]], $all, 'answer_incomplete'];
        yield 'not JSON' => [['raw' => '<html>'], $all, 'answer_incomplete'];
        yield '503 with settled siblings' => [$pending(['accepted' => 1, 'ids' => ['a'], 'rejected' => [['index' => 1, 'reason' => 'r', 'code' => 'invalid_event']], 'warnings' => [], 'indices' => [2], 'eventIds' => ['c']]), ['delivered', 'rejected:invalid_event', 'pending'], 'http_error'];
        yield '503 whose positions and ids disagree' => [$pending(['accepted' => 2, 'ids' => ['a', 'b'], 'rejected' => [], 'warnings' => [], 'indices' => [2], 'eventIds' => ['b']]), $all, 'http_error'];
        yield '503 that leaves a position out' => [$pending(['accepted' => 1, 'ids' => ['a'], 'rejected' => [], 'warnings' => [], 'indices' => [2], 'eventIds' => ['c']]), $all, 'http_error'];
        yield '503 from a proxy' => [['status' => 503, 'body' => ['accepted' => 3, 'ids' => ['a', 'b', 'c'], 'rejected' => []]], $all, 'http_error'];
        yield '401' => [['status' => 401, 'body' => ['error' => ['code' => 'unauthorized']]], $all, 'http_error'];
        yield '500 with a success body' => [['status' => 500, 'body' => ['accepted' => 3, 'ids' => ['a', 'b', 'c'], 'rejected' => []]], $all, 'http_error'];
        yield 'too slow' => [['delayMs' => 700], $all, 'request_timeout'];
    }

    /**
     * @param  array<string, mixed>  $answer
     * @param  list<string>  $expected
     */
    #[DataProvider('answers')]
    public function test_only_an_answer_that_names_an_event_settles_it(array $answer, array $expected, ?string $failure): void
    {
        self::$server->answer(['headers' => ['Retry-After: 7']] + $answer);
        $attempt = (new Client(self::$server->url, 'lb_ingest_fictional', 500))->deliver(array_map(fn (string $id): PreparedEvent => new PreparedEvent($id, json_encode(['id' => $id, 'action' => 'a'], JSON_THROW_ON_ERROR)), ['a', 'b', 'c']));
        $shown = array_map(fn (Outcome $outcome): string => rtrim($outcome->state->value.':'.($outcome->code ?? implode(',', $outcome->warnings)), ':'), $attempt->outcomes);
        self::assertSame($expected, $shown);
        self::assertSame($failure, $attempt->failure?->reason);
        self::assertSame($failure === 'request_timeout' ? null : 7, $attempt->retryAfterSeconds);
    }

    public function test_it_sends_the_prepared_bytes(): void
    {
        $event = new PreparedEvent('e1', '{"id":"e1","action":"a","metadata":{"price":19.90,"z":1,"a":"é/"}}');
        (new Client(self::$server->url.'/', 'lb_ingest_fictional'))->deliver([$event]);
        $request = self::$server->requests()[count(self::$server->requests()) - 1];
        self::assertSame(['POST', '/v1/events', 'Bearer lb_ingest_fictional', 'subset', '{"events":['.$event->body.']}'], array_values($request));
    }

    public function test_it_does_not_take_the_key_to_another_address(): void
    {
        $other = new StandIn;
        self::$server->answer(['status' => 307, 'headers' => ["Location: $other->url/v1/events"]]);
        $attempt = (new Client(self::$server->url, 'lb_ingest_fictional'))->deliver([new PreparedEvent('a', '{}')]);
        self::assertSame(307, $attempt->failure?->status);
        self::assertSame([], $other->requests());
        $other->stop();
    }

    public function test_it_needs_https_outside_this_machine(): void
    {
        new Client('https://logbird.example', 'k');
        new Client('http://logbird.internal', 'k', allowInsecureHttp: true);
        foreach (['http://logbird.internal', 'logbird.example', 'https://user:pass@logbird.example', ''] as $endpoint) {
            try {
                new Client($endpoint, 'k');
                self::fail($endpoint);
            } catch (LogbirdException $error) {
                self::assertSame('endpoint_invalid', $error->reason);
            }
        }
    }

    public function test_it_fixes_the_id_and_the_time_of_an_event(): void
    {
        $event = (new EventPreparer)->prepare(['action' => 'a', 'actor' => null, 'metadata' => [], 'occurredAt' => new \DateTimeImmutable('2026-03-01 09:00:00.1234 +02:00')]);
        self::assertMatchesRegularExpression('/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/', $event->id);
        self::assertSame('{"id":"'.$event->id.'","action":"a","occurredAt":"2026-03-01T07:00:00.123Z"}', $event->body);
    }

    public function test_it_refuses_an_event_that_logbird_would_refuse(): void
    {
        $events = [
            'event_invalid' => [[], ['action' => ' '], ['action' => 'a', 'id' => ' '], ['action' => 'a', 'id' => 7], ['action' => 'a', 'id' => str_repeat('é', 257)], ['action' => 'a', 'id' => "a\0"], ['action' => 'a', 'description' => "\xB1"]],
            'event_too_large' => [['action' => 'a', 'metadata' => ['text' => str_repeat('x', 256 * 1024)]]],
        ];
        foreach ($events as $reason => $list) {
            foreach ($list as $event) {
                try {
                    (new EventPreparer)->prepare($event);
                    self::fail($reason);
                } catch (LogbirdException $error) {
                    self::assertSame($reason, $error->reason);
                }
            }
        }
    }
}
