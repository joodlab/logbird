<?php

declare(strict_types=1);

namespace Logbird\Laravel;

use Closure;
use Illuminate\Database\Connection;
use Illuminate\Database\Query\Builder;
use Illuminate\Database\Query\Expression;
use Illuminate\Support\Facades\Date;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Logbird\Attempt;
use Logbird\Client;
use Logbird\EventPreparer;
use Logbird\EventState;
use Logbird\LogbirdException;
use Logbird\PreparedEvent;
use stdClass;

/**
 * Events stored in the application's own database, in the transaction of the change they describe. An event is settled
 * only by an answer from Logbird that names it.
 */
final class Outbox
{
    private const MAX_BACKOFF_MS = 5 * 60_000;

    private const LEASE_MARGIN_MS = 30_000;

    /** Statuses that the content of a single event can cause. */
    private const CONTENT_STATUSES = [400, 403, 422, 500];

    /** @param  Closure(): Client  $client  Built only when events are delivered. */
    public function __construct(
        private readonly EventPreparer $preparer,
        private readonly Closure $client,
        private readonly ?string $connection = null,
        private readonly string $table = 'logbird_outbox',
        private readonly int $batchSize = 100,
        private readonly int $timeoutMs = 30_000,
        private readonly int $warnAfterSeconds = 300,
        private readonly int $criticalAfterSeconds = 1800,
    ) {
        if ($batchSize < 1 || $batchSize > Client::MAX_REQUEST_EVENTS) {
            throw new LogbirdException('options_invalid', 'batch_size must be from 1 to 1000.');
        }
    }

    /**
     * Stores one event in the open transaction: it exists if and only if that transaction commits.
     *
     * @param  array<string, mixed>  $event
     * @return string The event id.
     *
     * @throws LogbirdException `transaction_required`, `id_conflict`, or a reason from EventPreparer. Let it end your
     *                          transaction, or the change commits without its event.
     */
    public function store(array $event): string
    {
        if ($this->db()->transactionLevel() === 0) {
            throw new LogbirdException('transaction_required', 'Record the event in the database transaction of the change it describes, or use recordAlone() when there is no change.');
        }

        return $this->insert($this->preparer->prepare($event));
    }

    /**
     * Stores one event that belongs to no database change, such as a denied request.
     *
     * @param  array<string, mixed>  $event
     */
    public function storeAlone(array $event): string
    {
        return $this->insert($this->preparer->prepare($event));
    }

    private function insert(PreparedEvent $event): string
    {
        $now = self::now();
        $stored = $this->rows()->insertOrIgnore([
            'id' => $event->id, 'body' => $event->body, 'bytes' => strlen($event->body), 'created_at' => $now, 'available_at' => $now,
        ]);
        // The same event again changes nothing. Anything else must not be lost silently.
        if ($stored === 0 && $this->rows()->where('id', $event->id)->value('body') !== $event->body) {
            throw new LogbirdException('id_conflict', 'This event id is already used with different content.');
        }

        return $event->id;
    }

    /**
     * Sends due events until none is left, a request settles nothing, or `$stop` returns true between requests. Several
     * processes can deliver at once.
     *
     * @param  (Closure(): bool)|null  $stop
     */
    public function deliver(?Closure $stop = null): Delivery
    {
        $client = ($this->client)();
        $counts = ['pending' => 0, 'delivered' => 0, 'rejected' => 0];
        $failure = null;
        $limit = $this->batchSize;
        while ($stop === null || ! $stop()) {
            $token = (string) Str::uuid();
            $claimed = $this->claim($token, $limit);
            if ($claimed === []) {
                break;
            }
            $attempt = $client->deliver(array_map(fn (stdClass $row): PreparedEvent => new PreparedEvent($row->id, $row->body), $claimed));
            // A proxy can allow less than Logbird does. Find a size it accepts.
            $tooLarge = $attempt->failure?->status === 413 && count($claimed) > 1;
            $this->settle($token, $claimed, $attempt, $tooLarge);
            $settled = 0;
            foreach ($attempt->outcomes as $outcome) {
                $counts[$outcome->state->value]++;
                $settled += $outcome->state === EventState::Pending ? 0 : 1;
            }
            $failure = $attempt->failure ?? $failure;
            if ($tooLarge) {
                $limit = intdiv(count($claimed) + 1, 2);
            } elseif ($settled === 0) {
                return new Delivery($counts['delivered'], $counts['rejected'], $counts['pending'], $failure, stopped: true);
            }
        }

        return new Delivery($counts['delivered'], $counts['rejected'], $counts['pending'], $failure, stopped: false);
    }

    /**
     * Leases the due events that fit one request. An event that was in three failed requests, the last one refused with
     * a status its content can cause, is sent alone, so it cannot hold back the others.
     *
     * @return list<stdClass>
     */
    private function claim(string $token, int $limit): array
    {
        return $this->db()->transaction(function () use ($token, $limit): array {
            $now = self::now();
            $due = $this->due($now)->orderBy('available_at')->orderBy('seq')->limit($limit)
                // SQLite has no row locks. The repeated condition below keeps two processes apart there.
                ->lock('for update skip locked')->get(['seq', 'bytes', 'attempts', 'last_status']);
            $budget = Client::MAX_REQUEST_BYTES - strlen('{"events":[]}');
            $chosen = [];
            foreach ($due as $row) {
                $alone = $row->attempts >= 3 && in_array((int) $row->last_status, self::CONTENT_STATUSES, true);
                $budget -= $alone ? Client::MAX_REQUEST_BYTES : $row->bytes + 1;
                if ($budget < 0 && $chosen !== []) {
                    break;
                }
                $chosen[] = $row->seq;
            }
            if ($chosen === []) {
                return [];
            }
            $this->due($now)->whereIn('seq', $chosen)->update([
                'lease_token' => $token,
                'available_at' => $now + $this->timeoutMs + self::LEASE_MARGIN_MS,
                'attempts' => new Expression('attempts + 1'),
                'last_attempt_at' => $now,
            ]);

            return array_values($this->rows()->where('lease_token', $token)->orderBy('seq')->get(['seq', 'id', 'body', 'attempts'])->all());
        });
    }

    private function due(int $now): Builder
    {
        return $this->rows()->where('state', EventState::Pending->value)->where('available_at', '<=', $now);
    }

    /** @param  list<stdClass>  $claimed */
    private function settle(string $token, array $claimed, Attempt $attempt, bool $retryNow): void
    {
        $this->db()->transaction(function () use ($token, $claimed, $attempt, $retryNow): void {
            $now = self::now();
            $clear = ['lease_token' => null, 'last_error' => null, 'last_status' => null, 'reject_code' => null, 'warnings' => null, 'settled_at' => $now];
            $plain = [];
            foreach ($claimed as $index => $row) {
                $outcome = $attempt->outcomes[$index];
                if ($outcome->state === EventState::Delivered && $outcome->warnings === []) {
                    $plain[] = $row->seq;

                    continue;
                }
                $query = $this->rows()->where('seq', $row->seq);
                match ($outcome->state) {
                    EventState::Delivered => $query->where('state', '<>', 'delivered')
                        ->update(['state' => 'delivered', 'warnings' => implode(',', $outcome->warnings)] + $clear),
                    EventState::Rejected => $query->where('state', 'pending')->where('lease_token', $token)
                        ->update(['state' => 'rejected', 'reject_code' => $outcome->code] + $clear),
                    EventState::Pending => $query->where('state', 'pending')->where('lease_token', $token)->update([
                        'lease_token' => null,
                        'last_error' => mb_substr($attempt->failure->serverCode ?? $attempt->failure->reason ?? 'unknown', 0, 64),
                        'last_status' => $attempt->failure?->status,
                        'available_at' => $now + ($retryNow ? 0 : self::retryDelayMs((int) $row->attempts, $attempt->retryAfterSeconds)),
                    ]),
                };
            }
            // A receipt is a fact even when the lease ended first. Any other result counts only while the lease is ours.
            if ($plain !== []) {
                $this->rows()->whereIn('seq', $plain)->where('state', '<>', 'delivered')->update(['state' => 'delivered'] + $clear);
            }
        });
    }

    /** Doubles from one second to five minutes, with jitter. The server's Retry-After replaces the doubling. */
    private static function retryDelayMs(int $attempts, ?int $retryAfterSeconds): int
    {
        $base = min(self::MAX_BACKOFF_MS, $retryAfterSeconds !== null ? $retryAfterSeconds * 1000 : 1000 * 2 ** min($attempts - 1, 20));

        return (int) ($base * (1 + random_int(0, 250) / 1000));
    }

    /**
     * Sends settled events again with their original id and bytes, after the cause was fixed in Logbird. An event that is
     * already stored is not duplicated.
     *
     * @param  list<string>  $ids
     * @return int How many events were changed. Pending and corrected events are not.
     */
    public function requeue(array $ids): int
    {
        return $this->rows()->whereIn('id', $ids)->where('state', '<>', 'pending')->whereNull('corrected_by')->update([
            'state' => 'pending', 'available_at' => self::now(), 'settled_at' => null, 'warnings' => null, 'reject_code' => null, 'resolved_at' => null, 'dismiss_reason' => null,
        ]);
    }

    /**
     * Accepts that rejected events will not reach Logbird. The rows stay, with the reason.
     *
     * @param  list<string>  $ids
     * @return int How many events were changed.
     */
    public function dismiss(array $ids, string $reason): int
    {
        if (trim($reason) === '') {
            throw new LogbirdException('options_invalid', 'A dismissal needs a reason.');
        }

        return $this->unresolved()->whereIn('id', $ids)->update(['resolved_at' => self::now(), 'dismiss_reason' => $reason]);
    }

    /**
     * Replaces a rejected event with a corrected one under a new id. The original row stays, and the correction names it
     * in `context.parentEventId`.
     *
     * @param  Closure(array<string, mixed>): array<string, mixed>  $change  Gets the rejected event, already redacted.
     * @return string The new event id.
     */
    public function correct(string $id, Closure $change): string
    {
        return $this->db()->transaction(function () use ($id, $change): string {
            $body = $this->unresolved()->where('id', $id)->lockForUpdate()->value('body');
            if (! is_string($body)) {
                throw new LogbirdException('not_correctable', 'Only a rejected event that is not corrected or dismissed can be corrected.');
            }
            /** @var array<string, mixed> $original */
            $original = json_decode($body, true, flags: JSON_THROW_ON_ERROR);
            unset($original['id']);
            $corrected = $change($original);
            $context = $corrected['context'] ?? [];
            $corrected['context'] = ['parentEventId' => $id] + (is_array($context) ? $context : []);
            $event = $this->preparer->prepare($corrected);
            if ($event->id === $id) {
                throw new LogbirdException('id_conflict', 'A correction needs a new event id.');
            }
            $this->insert($event);
            if ($this->unresolved()->where('id', $id)->update(['resolved_at' => self::now(), 'corrected_by' => $event->id]) !== 1) {
                throw new LogbirdException('not_correctable', 'Another process resolved the event first.');
            }

            return $event->id;
        });
    }

    /** Deletes at most 10,000 delivered events settled more than `$days` days ago. Never a pending or rejected one. */
    public function prune(int $days): int
    {
        if ($days < 1) {
            throw new LogbirdException('options_invalid', 'Keep delivered events for at least one day.');
        }
        $old = $this->rows()->where('state', 'delivered')->where('settled_at', '<', self::now() - $days * 86_400_000)
            ->orderBy('settled_at')->limit(10_000)->pluck('seq');
        $deleted = 0;
        foreach ($old->chunk(1000) as $chunk) {
            $deleted += $this->rows()->whereIn('seq', $chunk->all())->where('state', 'delivered')->delete();
        }

        return $deleted;
    }

    /**
     * Rejected events that nobody corrected, requeued or dismissed, oldest first.
     *
     * @return list<array{id: string, code: string}>
     */
    public function rejected(int $limit = 100): array
    {
        return array_values($this->unresolved()->orderBy('seq')->limit($limit)->get(['id', 'reject_code'])
            ->map(fn (stdClass $row): array => ['id' => $row->id, 'code' => $row->reject_code])->all());
    }

    /**
     * The state of delivery, in the `logbird.capture-health.v1` format. It throws when the database does not answer:
     * treat that as unknown, never as healthy.
     *
     * @return array<string, mixed>
     */
    public function health(): array
    {
        $now = self::now();
        $pending = $this->rows()->where('state', 'pending');
        $leased = fn (): Builder => (clone $pending)->whereNotNull('lease_token');
        $count = (clone $pending)->count();
        $oldest = (clone $pending)->min('created_at');
        $oldestAge = $oldest === null ? null : max(0, intdiv($now - (int) $oldest, 1000));
        $readySince = (clone $pending)->where('available_at', '<=', $now)->min('available_at');
        $lastAttempt = (clone $pending)->max('last_attempt_at');
        $lastDelivered = $this->rows()->where('state', 'delivered')->max('settled_at');
        $failures = (clone $pending)->whereNotNull('last_error')->groupBy('last_error', 'last_status')->orderBy('last_error')
            ->selectRaw('last_error as code, last_status as status, count(*) as events')->get()
            ->map(fn (stdClass $row): array => ['code' => $row->code, 'status' => $row->status === null ? null : (int) $row->status, 'count' => (int) $row->events]);
        $codes = $this->unresolved()->groupBy('reject_code')->orderBy('reject_code')->selectRaw('reject_code as code, count(*) as events')->get()
            ->map(fn (stdClass $row): array => ['code' => $row->code, 'count' => (int) $row->events]);
        $rejected = (int) $codes->sum('count');

        $reasons = [];
        if ($rejected > 0) {
            $reasons[] = ['code' => 'events_rejected', 'severity' => 'critical', 'count' => $rejected];
        }
        // Repeating cannot fix these: a bad key, a wrong endpoint, a limit in a proxy.
        $refused = (int) $failures->filter(fn (array $failure): bool => $failure['status'] !== null
            && $failure['status'] >= 300 && $failure['status'] < 500 && ! in_array($failure['status'], [408, 429], true))->sum('count');
        if ($refused > 0) {
            $reasons[] = ['code' => 'delivery_refused', 'severity' => 'critical', 'count' => $refused];
        }
        // Events are due, yet nothing tried to send any for the whole threshold.
        $quietSince = max((int) $readySince, (int) $lastAttempt, (int) $lastDelivered);
        if ($readySince !== null && $now - $quietSince >= $this->warnAfterSeconds * 1000) {
            $reasons[] = ['code' => 'drain_stalled', 'severity' => 'critical', 'count' => $count];
        }
        if ($oldestAge !== null && $oldestAge >= $this->warnAfterSeconds) {
            $reasons[] = ['code' => 'backlog_delayed', 'severity' => $oldestAge >= $this->criticalAfterSeconds ? 'critical' : 'warning', 'count' => $count];
        }
        $worst = in_array('critical', array_column($reasons, 'severity'), true) ? 'critical' : ($reasons === [] ? 'ok' : 'warning');

        return [
            'schema' => 'logbird.capture-health.v1',
            'source' => $this->table,
            'checkedAt' => self::iso($now),
            'status' => $this->rows()->exists() ? $worst : 'no_data',
            'reasons' => $reasons,
            'pending' => [
                'count' => $count,
                'neverAttempted' => (clone $pending)->where('attempts', 0)->count(),
                'inFlight' => $leased()->where('available_at', '>', $now)->count(),
                'interrupted' => $leased()->where('available_at', '<=', $now)->count(),
                'awaitingReceipt' => (clone $pending)->whereNull('lease_token')->where('last_error', 'ingest_pending')->count(),
                'oldestAt' => self::iso($oldest),
                'oldestAgeSeconds' => $oldestAge,
                'lastAttemptAt' => self::iso($lastAttempt),
                'failures' => $failures->all(),
            ],
            'rejected' => ['unresolved' => $rejected, 'oldestAt' => self::iso($this->unresolved()->min('settled_at')), 'codes' => $codes->all()],
            'delivered' => ['lastAt' => self::iso($lastDelivered)],
            'thresholds' => ['warnAfterSeconds' => $this->warnAfterSeconds, 'criticalAfterSeconds' => $this->criticalAfterSeconds],
        ];
    }

    private function unresolved(): Builder
    {
        return $this->rows()->where('state', 'rejected')->whereNull('resolved_at');
    }

    private function rows(): Builder
    {
        return $this->db()->table($this->table);
    }

    private function db(): Connection
    {
        return DB::connection($this->connection);
    }

    private static function now(): int
    {
        return (int) Date::now()->getTimestampMs();
    }

    private static function iso(int|string|null $ms): ?string
    {
        return $ms === null ? null : EventPreparer::time(Date::createFromTimestampMs($ms));
    }
}
