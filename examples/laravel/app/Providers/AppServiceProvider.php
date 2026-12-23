<?php

namespace App\Providers;

use App\Http\Middleware\AuthenticateOnce;
use App\Models\User;
use Illuminate\Auth\Events\Failed;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Gate;
use Illuminate\Support\Facades\Route;
use Illuminate\Support\ServiceProvider;
use Logbird\Laravel\Facades\Logbird;

class AppServiceProvider extends ServiceProvider
{
    public function boot(): void
    {
        Route::aliasMiddleware('auth.basic.once', AuthenticateOnce::class);
        Gate::define('view-history', fn (User $user): bool => $user->role === 'admin');

        // The signed-in user decides the tenant. Nothing in the request can.
        Logbird::resolveTenantUsing(fn (): ?string => Auth::user()?->account_id);
        Logbird::resolveActorUsing(fn (?User $user): ?array => $user === null ? null : ['type' => 'user', 'id' => (string) $user->id, 'name' => $user->name]);

        // Nobody is signed in, so the event belongs to no tenant.
        Event::listen(fn (Failed $event) => Logbird::recordAlone('user.sign_in_failed', [
            'tenant' => null,
            'outcome' => 'failure',
            'targets' => $event->user === null ? [] : [['type' => 'user', 'id' => (string) $event->user->getAuthIdentifier()]],
        ]));
    }
}
