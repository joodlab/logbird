<?php

declare(strict_types=1);

namespace Logbird\Laravel;

use Illuminate\Queue\Events\JobAttempted;
use Illuminate\Queue\Events\JobProcessing;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\ServiceProvider;
use Logbird\Client;
use Logbird\EventPreparer;
use Logbird\History;
use Logbird\Redactor;

final class LogbirdServiceProvider extends ServiceProvider
{
    public function register(): void
    {
        $this->mergeConfigFrom(__DIR__.'/../../config/logbird.php', 'logbird');
        $this->app->singleton(Redactor::class, fn (): Redactor => new Redactor(...config('logbird.redaction')));
        // Resolvers are registered once, at boot. Per-request values are read from the current request and guard.
        $this->app->singleton(AuditContext::class);
        $this->app->singleton(Outbox::class, fn (): Outbox => new Outbox(
            new EventPreparer($this->app->make(Redactor::class)),
            fn (): Client => new Client((string) config('logbird.endpoint'), (string) config('logbird.ingest_key'), config('logbird.timeout_seconds') * 1000, (bool) config('logbird.allow_insecure_http')),
            config('logbird.connection'),
            config('logbird.table'),
            config('logbird.batch_size'),
            config('logbird.timeout_seconds') * 1000,
            config('logbird.warn_after_seconds'),
            config('logbird.critical_after_seconds'),
        ));
        $this->app->singleton(Logbird::class, fn (): Logbird => new Logbird(
            $this->app->make(AuditContext::class),
            $this->app->make(Outbox::class),
            fn (string $tenantId, ?array $target): History => new History(
                (string) config('logbird.endpoint'), (string) config('logbird.read_key'), $tenantId, $target, config('logbird.history_mask'),
                allowInsecureHttp: (bool) config('logbird.allow_insecure_http'),
            ),
        ));
    }

    public function boot(): void
    {
        Queue::createPayloadUsing(static fn (): array => ['logbird' => app(AuditContext::class)->carry()]);
        Event::listen(JobProcessing::class, static fn (JobProcessing $event) => app(AuditContext::class)->enterJob($event->job));
        // Raised once for each attempt, whether it succeeded, failed or was released.
        Event::listen(JobAttempted::class, static fn (JobAttempted $event) => app(AuditContext::class)->leaveJob($event->job));

        if ($this->app->runningInConsole()) {
            $this->publishes([__DIR__.'/../../config/logbird.php' => config_path('logbird.php')], 'logbird-config');
            $this->publishesMigrations([__DIR__.'/../../database/migrations' => database_path('migrations')], 'logbird-migrations');
            $this->commands([Console\DeliverCommand::class, Console\StatusCommand::class, Console\RequeueCommand::class, Console\DismissCommand::class, Console\PruneCommand::class]);
        }
    }
}
