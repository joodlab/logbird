<?php

use Illuminate\Foundation\Application;
use Illuminate\Foundation\Configuration\Exceptions;
use Logbird\LogbirdException;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(api: __DIR__.'/../routes/api.php', commands: __DIR__.'/../routes/console.php', apiPrefix: '')
    ->withMiddleware()
    ->withExceptions(function (Exceptions $exceptions): void {
        $exceptions->shouldRenderJsonWhen(fn (): bool => true);
        // A history that cannot be read is an error, never an empty list.
        $exceptions->render(fn (LogbirdException $error) => match ($error->reason) {
            'history_query_invalid' => response()->json(['error' => $error->reason], 400),
            'history_unavailable', 'request_failed', 'request_timeout' => response()->json(['error' => 'history_unavailable'], 503),
            default => null,
        });
    })
    ->create();
