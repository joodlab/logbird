<?php

declare(strict_types=1);

namespace Logbird\Tests\Laravel;

use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;
use Logbird\Attempt;
use Logbird\EventState;
use Logbird\Laravel\Facades\Logbird;
use Logbird\Laravel\Outbox;
use Logbird\LogbirdException;
use Logbird\Outcome;
use PHPUnit\Framework\Attributes\RequiresPhpExtension;
use RuntimeException;

final class OutboxTest extends TestCase
{
    private int $before = 0;

    protected function setUp(): void
    {
        parent::setUp();
        $this->before = count(self::$server->requests());
    }

    private function deliver(): string
    {
        $run = Logbird::outbox()->deliver();

        return "$run->delivered/$run->rejected/$run->pending";
    }

    /** @param  array<string, mixed>  $event */
    private function record(string $id, array $event = []): string
    {
        return DB::transaction(fn (): string => Logbird::record('invoice.sent', ['id' => $id, 'occurredAt' => '2026-12-01T10:00:00.000Z'] + $event));
    }

    private function reason(callable $call): string
    {
        try {
            $call();
        } catch (LogbirdException $error) {
            return $error->reason;
        }

        return 'none';
    }

    public function test_an_event_exists_only_if_its_change_commits(): void
    {
        $change = function (bool $fail): void {
            DB::transaction(function () use ($fail): void {
                $invoice = Invoice::create(['status' => 'draft']);
                Logbird::record('invoice.created', ['id' => $fail ? 'rolled_back' : 'committed', 'targets' => [['type' => 'invoice', 'id' => (string) $invoice->id]]]);
                if ($fail) {
                    throw new RuntimeException('The payment provider refused');
                }
            });
        };
        try {
            $change(true);
        } catch (RuntimeException) {
        }
        self::assertSame([0, 'absent'], [Invoice::count(), $this->state('rolled_back')]);
        $change(false);
        self::assertSame([1, 'pending'], [Invoice::count(), $this->state('committed')]);
        self::assertSame('1/0/0', $this->deliver());
        self::assertSame(['committed'], $this->sent($this->before));
    }

    public function test_an_inner_rollback_removes_only_its_own_event(): void
    {
        DB::transaction(function (): void {
            Logbird::record('order.placed', ['id' => 'outer']);
            try {
                DB::transaction(function (): void {
                    Logbird::record('coupon.used', ['id' => 'inner']);
                    throw new RuntimeException;
                });
            } catch (RuntimeException) {
            }
        });
        self::assertSame(['pending', 'absent'], [$this->state('outer'), $this->state('inner')]);
    }

    public function test_a_refused_event_stops_its_change(): void
    {
        $this->record('taken');
        foreach (['id_conflict' => ['id' => 'taken', 'description' => 'other'], 'event_too_large' => ['metadata' => ['x' => str_repeat('x', 300_000)]]] as $reason => $event) {
            self::assertSame($reason, $this->reason(fn () => DB::transaction(function () use ($event): void {
                Invoice::create(['status' => 'draft']);
                Logbird::record('invoice.created', $event);
            })));
        }
        self::assertSame(0, Invoice::count());
        self::assertSame('taken', $this->record('taken'), 'the same event again changes nothing');
        self::assertSame('transaction_required', $this->reason(fn () => Logbird::record('invoice.created')));
        self::assertSame('pending', $this->state(Logbird::recordAlone('invoice.view_denied', ['outcome' => 'denied'])));
    }

    public function test_the_table_never_holds_a_secret(): void
    {
        $this->record('e1', [
            'changes' => [['field' => 'password', 'before' => 'hunter2', 'after' => 'hunter3']],
            'metadata' => ['apiKey' => 'plain-key', 'note' => 'card 4111 1111 1111 1111', 'url' => 'https://app:s3cr3t@db.example'],
        ]);
        $body = (string) DB::table('logbird_outbox')->value('body');
        foreach (['hunter2', 'hunter3', 'plain-key', '4111 1111', 's3cr3t'] as $secret) {
            self::assertStringNotContainsString($secret, $body);
        }
        self::assertStringContainsString('****1111', $body);
    }

    public function test_every_attempt_sends_the_same_id_and_bytes(): void
    {
        $this->record('e1', ['metadata' => ['price' => 19.9, 'name' => 'Zoë/']]);
        self::$server->answer(['status' => 500], ['delayMs' => 1300], ['status' => 503, 'raw' => 'busy'], ['status' => 429, 'headers' => ['Retry-After: 120']]);
        foreach ([2, 3, 6, 100] as $wait) {
            self::assertSame('0/0/1', $this->deliver());
            self::assertSame('0/0/0', $this->deliver(), 'it is not due yet');
            $this->travel($wait)->seconds();
        }
        self::assertSame('0/0/0', $this->deliver(), 'Retry-After is kept');
        $this->travel(60)->seconds();
        self::assertSame('1/0/0', $this->deliver());
        $bodies = array_column(array_slice(self::$server->requests(), $this->before), 'body');
        self::assertCount(5, $bodies);
        self::assertCount(1, array_unique($bodies));
        self::assertSame('delivered', $this->state('e1'));
    }

    public function test_a_partial_answer_settles_only_what_it_names(): void
    {
        array_map(fn (string $id): string => $this->record($id), ['stored', 'refused', 'open']);
        self::$server->answer(['status' => 503, 'body' => ['error' => ['code' => 'ingest_pending', 'details' => [
            'accepted' => 1, 'ids' => ['stored'], 'rejected' => [['index' => 1, 'reason' => 'r', 'code' => 'duplicate_id_conflict']], 'warnings' => [], 'indices' => [2], 'eventIds' => ['open'],
        ]]]]);
        self::assertSame('1/1/1', $this->deliver());
        self::assertSame(['delivered', 'rejected', 'pending'], array_map($this->state(...), ['stored', 'refused', 'open']));
        self::assertSame('ingest_pending', DB::table('logbird_outbox')->where('id', 'open')->value('last_error'));
        $this->travel(5)->seconds();
        self::assertSame('1/0/0', $this->deliver());
        self::assertSame(['stored,refused,open', 'open'], $this->sent($this->before));
    }

    public function test_a_rejected_event_waits_for_a_person(): void
    {
        array_map(fn (string $id): string => $this->record($id, ['targets' => [['type' => 'invoice', 'id' => '7']]]), ['a', 'b', 'c']);
        $reject = fn (int $index): array => ['index' => $index, 'reason' => 'r', 'code' => 'invalid_event'];
        self::$server->answer(['body' => ['accepted' => 0, 'ids' => [], 'rejected' => [$reject(0), $reject(1), $reject(2)]]]);
        self::assertSame('0/3/0', $this->deliver());
        $this->travel(1)->days();
        self::assertSame('0/0/0', $this->deliver(), 'it is never retried on its own');
        self::assertSame(1, Artisan::call('logbird:status'));
        self::assertStringContainsString("Rejected: 3\n  a: invalid_event", Artisan::output());

        $new = Logbird::outbox()->correct('a', fn (array $event): array => ['description' => 'Fixed'] + $event);
        self::assertSame(['a', 'Fixed', '2026-12-01T10:00:00.000Z', '7'], [$this->stored($new)['context']['parentEventId'], $this->stored($new)['description'], $this->stored($new)['occurredAt'], $this->stored($new)['targets'][0]['id']]);
        self::assertSame('rejected', $this->state('a'));
        self::assertSame('not_correctable', $this->reason(fn () => Logbird::outbox()->correct('a', fn (array $event): array => $event)));
        self::assertSame(0, Logbird::outbox()->requeue(['a']), 'a corrected event is not sent again');

        self::assertSame(0, Artisan::call('logbird:requeue', ['id' => ['b']]));
        self::assertSame(2, Artisan::call('logbird:dismiss', ['id' => ['c']]));
        self::assertSame(0, Artisan::call('logbird:dismiss', ['id' => ['c'], '--reason' => 'Test data']));
        self::assertSame('2/0/0', $this->deliver());
        self::assertSame(0, Artisan::call('logbird:status', ['--json' => true]));
        self::assertSame('ok', json_decode(Artisan::output(), true)['status']);
    }

    public function test_a_stopped_process_gives_its_events_back(): void
    {
        $this->record('e1');
        // What a process leaves that died while sending.
        DB::table('logbird_outbox')->update(['lease_token' => 'gone', 'attempts' => 1, 'available_at' => now()->getTimestampMs() + 31_000]);
        self::assertSame('0/0/0', $this->deliver());
        $this->travel(32)->seconds();
        self::assertSame(1, Logbird::outbox()->health()['pending']['interrupted']);
        self::assertSame('1/0/0', $this->deliver());
    }

    public function test_one_bad_event_cannot_hold_back_the_others(): void
    {
        $this->record('bad');
        DB::table('logbird_outbox')->update(['attempts' => 3, 'last_status' => 500, 'last_error' => 'http_error']);
        $this->record('good');
        self::$server->answer(['body' => ['accepted' => 1, 'ids' => ['bad'], 'rejected' => []]]);
        $this->deliver();
        self::assertSame(['bad', 'good'], $this->sent($this->before));
    }

    public function test_it_finds_a_size_that_a_proxy_accepts(): void
    {
        array_map(fn (string $id): string => $this->record($id), ['a', 'b', 'c']);
        self::$server->answer(['status' => 413, 'raw' => 'too large']);
        self::assertSame('3/0/3', $this->deliver());
        self::assertSame(['a,b,c', 'a,b', 'c'], $this->sent($this->before));
    }

    public function test_requests_stay_under_the_size_limit(): void
    {
        foreach (range(1, 22) as $number) {
            $this->record("e$number", ['metadata' => ['text' => str_repeat('x', 250_000)]]);
        }
        self::assertSame('22/0/0', $this->deliver());
        $sizes = array_map(fn (array $request): int => strlen($request['body']), array_slice(self::$server->requests(), $this->before));
        self::assertCount(2, $sizes);
        self::assertLessThanOrEqual(5 * 1024 * 1024, max($sizes));
    }

    #[RequiresPhpExtension('pcntl')]
    #[RequiresPhpExtension('posix')]
    public function test_processes_that_deliver_together_do_not_share_an_event(): void
    {
        foreach (range(1, 40) as $number) {
            $this->record("e$number");
        }
        config(['logbird.batch_size' => 4]);
        $this->app->forgetInstance(Outbox::class);
        $children = [];
        DB::purge();
        for ($child = 0; $child < 4; $child++) {
            $pid = pcntl_fork();
            if ($pid === 0) {
                try {
                    // SQLite can answer "locked" instead of waiting. The command then runs again, as a scheduler would.
                    retry(20, fn () => $this->app->make(Outbox::class)->deliver(), 50);
                } catch (\Throwable $error) {
                    fwrite(STDERR, $error->getMessage());
                }
                // Ends the child without running PHPUnit's shutdown or any further test.
                posix_kill(getmypid(), SIGKILL);
            }
            $children[] = $pid;
        }
        foreach ($children as $pid) {
            pcntl_waitpid($pid, $status);
        }
        $sent = explode(',', implode(',', $this->sent($this->before)));
        self::assertCount(40, $sent);
        self::assertCount(40, array_unique($sent));
        self::assertSame(40, DB::table('logbird_outbox')->where('state', 'delivered')->count());
    }

    public function test_a_late_receipt_still_counts(): void
    {
        $this->record('e1');
        DB::table('logbird_outbox')->update(['lease_token' => 'first', 'attempts' => 1, 'available_at' => 0]);
        self::$server->answer(['status' => 500]);
        self::assertSame('0/0/1', $this->deliver());
        $settle = new \ReflectionMethod(Logbird::outbox(), 'settle');
        $row = (object) ['seq' => DB::table('logbird_outbox')->value('seq'), 'attempts' => 1];
        $late = fn (Outcome $outcome) => $settle->invoke(Logbird::outbox(), 'first', [$row], new Attempt([$outcome], null, null), false);
        $late(new Outcome(EventState::Rejected, 'invalid_event'));
        self::assertSame('pending', $this->state('e1'), 'a refusal counts only while the lease is held');
        $late(new Outcome(EventState::Delivered));
        self::assertSame('delivered', $this->state('e1'));
    }

    public function test_status_tells_a_problem_from_silence(): void
    {
        $status = fn (): array => [Logbird::outbox()->health()['status'], array_column(Logbird::outbox()->health()['reasons'], 'code')];
        self::assertSame(['no_data', []], $status());
        $this->record('e1');
        self::assertSame(['ok', []], $status());
        $this->travel(6)->minutes();
        self::assertSame(['critical', ['drain_stalled', 'backlog_delayed']], $status());
        self::$server->answer(['status' => 401, 'body' => ['error' => ['code' => 'unauthorized']]]);
        self::assertSame(1, Artisan::call('logbird:deliver'));
        self::assertStringContainsString('HTTP 401', Artisan::output());
        self::assertSame(['critical', ['delivery_refused', 'backlog_delayed']], $status());
        $this->travel(1)->minutes();
        self::assertSame(0, Artisan::call('logbird:deliver'));
        self::assertSame(['ok', []], $status());
    }

    public function test_pruning_keeps_what_was_not_delivered(): void
    {
        $this->record('old');
        $this->deliver();
        $this->travel(31)->days();
        $this->record('waiting');
        DB::table('logbird_outbox')->where('id', 'waiting')->update(['created_at' => 0]);
        Artisan::call('logbird:prune');
        self::assertSame(['absent', 'pending'], [$this->state('old'), $this->state('waiting')]);
    }
}
