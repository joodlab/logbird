<?php

declare(strict_types=1);

namespace Logbird\Laravel;

use Closure;
use Illuminate\Contracts\Auth\Authenticatable;
use Illuminate\Database\Eloquent\Model;
use Logbird\History;
use Logbird\LogbirdException;

/** Behind the `Logbird` facade. */
final class Logbird
{
    /** @param  Closure(string, array{type: string, id: string}|null): History  $history */
    public function __construct(private readonly AuditContext $context, private readonly Outbox $outbox, private readonly Closure $history) {}

    /**
     * Records what happened, inside the database transaction of the change it describes. The actor, tenant, executor and
     * correlation ids come from the server's context. A field in `$event` replaces them, and null leaves one out.
     *
     * @param  array<string, mixed>  $event  `targets`, `changes`, `metadata`, `outcome` and the other envelope fields.
     * @return string The event id. Pass it as `context.parentEventId` of an event this one caused.
     *
     * @throws LogbirdException Let it end your transaction, or the change commits without its event.
     */
    public function record(string $action, array $event = []): string
    {
        return $this->outbox->store($this->envelope($action, $event));
    }

    /**
     * Records something that changed no data, such as a denied request. Outside a transaction it is stored at once.
     *
     * @param  array<string, mixed>  $event
     */
    public function recordAlone(string $action, array $event = []): string
    {
        return $this->outbox->storeAlone($this->envelope($action, $event));
    }

    /**
     * @param  array<string, mixed>  $event
     * @return array<string, mixed>
     */
    private function envelope(string $action, array $event): array
    {
        $current = $this->context->current();
        if (array_key_exists('tenant', $event)) {
            $event['tenant'] = $event['tenant'] === null ? null : $this->knownTenant(AuditContext::tenant($event['tenant']));
        } elseif ($this->context->tenant !== null) {
            $current['tenant'] = $this->knownTenant($current['tenant'] ?? null);
        }
        if (is_array($event['context'] ?? null) && is_array($current['context'] ?? null)) {
            $event['context'] += $current['context'];
        }

        return ['action' => $action] + $event + $current + ['environment' => config('logbird.environment')];
    }

    private function knownTenant(mixed $tenant): mixed
    {
        return $tenant ?? throw new LogbirdException('tenant_missing', 'No tenant is known here. Pass one, or tenant => null for an event that belongs to none.');
    }

    /**
     * Runs the callback with other values, for work that has no signed-in user or acts for one tenant. Jobs it
     * dispatches inherit them. Returns what the callback returns, or null for a dispatched job.
     *
     * @template T
     *
     * @param  array<string, mixed>  $context  `actor`, `impersonator`, `tenant`, `executor` and `context`.
     * @param  Closure(): T  $callback
     * @return T|null
     */
    public function with(array $context, Closure $callback): mixed
    {
        return $this->context->with($context, $callback);
    }

    /**
     * How to describe the signed-in user. By default the actor is `['type' => 'user', 'id' => …]`.
     *
     * @param  Closure(?Authenticatable): (array<string, mixed>|null)  $resolver
     */
    public function resolveActorUsing(Closure $resolver): void
    {
        $this->context->actor = $resolver;
    }

    /**
     * How to find the tenant of the current request: its id, or an array with `id` and `name`. Use the signed-in user or
     * your tenancy package, never request input. Once set, recording without a tenant is an error.
     *
     * @param  Closure(): (array<string, mixed>|string|int|null)  $resolver
     */
    public function resolveTenantUsing(Closure $resolver): void
    {
        $this->context->tenant = $resolver;
    }

    /**
     * The history of the current tenant, or of one of its records. Check first that the user may see it.
     *
     * @param  array{type: string, id: string}|null  $target
     */
    public function history(?array $target = null): History
    {
        $tenant = $this->knownTenant($this->context->current()['tenant'] ?? null);

        return ($this->history)((string) $tenant['id'], $target);
    }

    /**
     * The `changes` of a model's last update, with casts applied. A hidden or encrypted attribute is listed without its
     * values. Empty for a model that was only created.
     *
     * @return list<array{field: string, before: mixed, after: mixed}>
     */
    public function changes(Model $model): array
    {
        return ModelChanges::of($model, config('logbird.redaction.replacement', '[redacted]'));
    }

    public function outbox(): Outbox
    {
        return $this->outbox;
    }
}
