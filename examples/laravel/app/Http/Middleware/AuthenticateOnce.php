<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Auth;
use Symfony\Component\HttpFoundation\Response;

/** HTTP Basic sign-in on every request, so the example needs no session. */
class AuthenticateOnce
{
    public function handle(Request $request, Closure $next): Response
    {
        return Auth::onceBasic() ?? $next($request);
    }
}
