<?php

declare(strict_types=1);

namespace Logbird\Laravel;

use Closure;
use Illuminate\Contracts\Auth\Authenticatable;
use Illuminate\Contracts\Queue\Job;
use Illuminate\Foundation\Bus\PendingDispatch;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\App;
use Illuminate\Support\Facades\Auth;
use Logbird\Redactor;
use Logbird\Text;
use Throwable;

/**
 * Who acts, for which tenant, in which operation. It comes from the signed-in user and the application's resolvers, and
 * travels with queued jobs. Request input and client headers never set an actor or a tenant.
 *
 * @internal
 */
final class AuditContext
{
    /** What a queued job inherits. The address and browser of the request are not among them: the worker has its own. */
    private const CARRIED = ['actor', 'impersonator', 'tenant'];

    private const CARRIED_IDS = ['operationId', 'requestId', 'traceId', 'parentEventId'];

    /** @var (Closure(?Authenticatable): (array<string, mixed>|null))|null */
    public ?Closure $actor = null;

    /** @var (Closure(): (array<string, mixed>|string|int|null))|null */
    public ?Closure $tenant = null;

    /** @var list<array{job: Job|null, values: array<string, mixed>}> The innermost job or with() call is last. */
    private array $frames = [];

    public function __construct(private readonly Redactor $redactor) {}

    /** @return array<string, mixed> Envelope fields. An unknown one is null. */
    public function current(): array
    {
        $frame = end($this->frames);
        if ($frame !== false) {
            return $frame['values'];
        }
        $request = App::make('request');
        $web = $request instanceof Request && (! App::runningInConsole() || $request->route() !== null);

        return [
            'actor' => $this->resolveActor(),
            'tenant' => $this->resolveTenant(),
            'executor' => $web ? ['type' => 'api'] : ['type' => 'script'],
            'context' => $request instanceof Request ? self::requestContext($request, $web) : [],
        ];
    }

    /** @return array<string, mixed>|null */
    private function resolveActor(): ?array
    {
        $user = Auth::user();
        if ($this->actor !== null) {
            return ($this->actor)($user);
        }

        return $user === null ? null : ['type' => 'user', 'id' => (string) $user->getAuthIdentifier()];
    }

    /** @return array<string, mixed>|null */
    private function resolveTenant(): ?array
    {
        $tenant = $this->tenant === null ? null : ($this->tenant)();

        return self::tenant($tenant);
    }

    /** @return array<string, mixed>|null */
    public static function tenant(mixed $tenant): ?array
    {
        $tenant = is_string($tenant) || is_int($tenant) ? ['id' => (string) $tenant] : $tenant;

        return is_array($tenant) && trim((string) ($tenant['id'] ?? '')) !== '' ? $tenant : null;
    }

    /** @return array<string, string> */
    private static function requestContext(Request $request, bool $web): array
    {
        // Kept on the request, so all its events share them. Attributes are set by the server only.
        $ids = $request->attributes->get('logbird');
        if (! is_array($ids)) {
            $ids = ['operationId' => Text::uuid()];
            if ($web) {
                $ids['requestId'] = Text::uuid();
                // Any caller can send this header: it links traces and proves nothing.
                $known = preg_match('/^(?!ff)([\da-f]{2})-(?!0{32})([\da-f]{32})-(?!0{16})[\da-f]{16}-[\da-f]{2}(-.*)?$/D', (string) $request->headers->get('traceparent'), $trace) === 1;
                if ($known && ($trace[1] !== '00' || ! isset($trace[3]))) {
                    $ids['traceId'] = $trace[2];
                }
            }
            $request->attributes->set('logbird', $ids);
        }

        return $web ? array_filter([...$ids, 'ip' => $request->ip(), 'userAgent' => mb_substr((string) $request->userAgent(), 0, 512)]) : $ids;
    }

    /**
     * @template T
     *
     * @param  array<string, mixed>  $values
     * @param  Closure(): T  $callback
     * @return T|null
     */
    public function with(array $values, Closure $callback): mixed
    {
        $current = $this->current();
        if (array_key_exists('tenant', $values)) {
            $values['tenant'] = self::tenant($values['tenant']);
        }
        $context = $values['context'] ?? [];
        $values['context'] = (is_array($context) ? $context : []) + (is_array($current['context'] ?? null) ? $current['context'] : []);
        $depth = count($this->frames);
        $this->frames[] = ['job' => null, 'values' => $values + $current];
        try {
            $result = $callback();

            // Laravel dispatches when this object is destroyed. Drop it here, while these values still apply.
            return $result instanceof PendingDispatch ? null : $result;
        } finally {
            unset($result);
            $this->frames = array_slice($this->frames, 0, $depth);
        }
    }

    /**
     * What to write in the payload of a job. It is redacted, because queues are stored too, and it never throws: a job
     * must not fail to start for its audit context.
     *
     * @return array<string, mixed>
     */
    public function carry(): array
    {
        try {
            $current = $this->current();
            $context = is_array($current['context'] ?? null) ? $current['context'] : [];
            $carried = array_filter(array_intersect_key($current, array_flip(self::CARRIED)));
            $carried['context'] = array_intersect_key($context, array_flip(self::CARRIED_IDS));

            /** @var array<string, mixed> */
            return json_decode($this->redactor->redact($carried), true, flags: JSON_THROW_ON_ERROR);
        } catch (Throwable $error) {
            report($error);

            return [];
        }
    }

    /** A worker keeps one process for many jobs, so a job uses only what its own payload carries, never the guard. */
    public function enterJob(Job $job): void
    {
        $carried = $job->payload()['logbird'] ?? null;
        $carried = is_array($carried) ? $carried : [];
        $context = is_array($carried['context'] ?? null) ? $carried['context'] : [];
        $values = array_intersect_key($carried, array_flip(self::CARRIED));
        $this->frames[] = ['job' => $job, 'values' => $values + [
            'actor' => null,
            'tenant' => null,
            'executor' => array_filter([
                'type' => 'worker',
                'id' => (string) $job->getQueue(),
                'name' => $job->resolveName(),
                'jobId' => (string) ($job->uuid() ?? $job->getJobId()),
                'attempt' => $job->attempts(),
            ]),
            'context' => array_intersect_key($context, array_flip(self::CARRIED_IDS)) + ['operationId' => Text::uuid()],
        ]];
    }

    public function leaveJob(Job $job): void
    {
        $frame = end($this->frames);
        if ($frame !== false && $frame['job'] === $job) {
            array_pop($this->frames);
        }
    }
}
