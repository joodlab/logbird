<?php

declare(strict_types=1);

namespace Logbird\Laravel\Facades;

use Illuminate\Support\Facades\Facade;

/**
 * @method static string record(string $action, array<string, mixed> $event = [])
 * @method static string recordAlone(string $action, array<string, mixed> $event = [])
 * @method static mixed with(array<string, mixed> $context, \Closure $callback)
 * @method static void resolveActorUsing(\Closure $resolver)
 * @method static void resolveTenantUsing(\Closure $resolver)
 * @method static \Logbird\History history(array{type: string, id: string}|null $target = null)
 * @method static list<array{field: string, before: mixed, after: mixed}> changes(\Illuminate\Database\Eloquent\Model $model)
 * @method static \Logbird\Laravel\Outbox outbox()
 *
 * @see \Logbird\Laravel\Logbird
 */
final class Logbird extends Facade
{
    protected static function getFacadeAccessor(): string
    {
        return \Logbird\Laravel\Logbird::class;
    }
}
