<?php

declare(strict_types=1);

namespace Logbird\Tests\Laravel;

use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Bus\Dispatchable;
use Illuminate\Http\Request;
use Illuminate\Queue\InteractsWithQueue;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Exceptions;
use Illuminate\Support\Facades\Route;
use Logbird\Laravel\Facades\Logbird;
use Logbird\LogbirdException;
use RuntimeException;

final class ContextTest extends TestCase
{
    protected function defineEnvironment($app): void
    {
        parent::defineEnvironment($app);
        $app->booted(fn () => Logbird::resolveTenantUsing(fn (): ?string => Auth::user()?->getAttribute('account_id')));
    }

    private function work(): void
    {
        Artisan::call('queue:work', ['--stop-when-empty' => true, '--sleep' => 0, '--tries' => 2]);
    }

    public function test_the_actor_and_tenant_come_from_the_server(): void
    {
        Route::post('/invoices', fn (): array => [Logbird::recordAlone('invoice.created'), Logbird::recordAlone('invoice.sent', ['context' => ['parentEventId' => 'cause']])]);
        $spoof = ['X-Tenant' => 'acct_other', 'X-User-Id' => 'someone', 'X-Request-Id' => 'chosen', 'X-Logbird-Operation' => 'chosen', 'User-Agent' => 'Fictional/1.0',
            'traceparent' => '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'];
        $ids = $this->actingAs($this->user('ana', 'acct_acme'))->postJson('/invoices', ['tenant' => 'acct_other', 'actor' => ['id' => 'someone']], $spoof)->assertOk()->json();
        [$first, $second] = array_map($this->stored(...), $ids);
        self::assertSame([['type' => 'user', 'id' => 'ana'], ['id' => 'acct_acme'], ['type' => 'api'], 'testing'], [$first['actor'], $first['tenant'], $first['executor'], $first['environment']]);
        self::assertSame(['4bf92f3577b34da6a3ce929d0e0e4736', '127.0.0.1', 'Fictional/1.0'], [$first['context']['traceId'], $first['context']['ip'], $first['context']['userAgent']]);
        self::assertStringNotContainsString('chosen', (string) json_encode($first));
        self::assertSame(['parentEventId' => 'cause'] + $first['context'], $second['context'], 'one request is one operation');
        $other = $this->actingAs($this->user('ben', 'acct_birch'))->postJson('/invoices')->json();
        self::assertSame(['ben', 'acct_birch'], [$this->stored($other[0])['actor']['id'], $this->stored($other[0])['tenant']['id']]);
        self::assertNotSame($first['context']['operationId'], $this->stored($other[0])['context']['operationId']);
    }

    public function test_an_event_without_a_known_tenant_is_refused(): void
    {
        try {
            Logbird::recordAlone('report.sent');
            self::fail('It was stored');
        } catch (LogbirdException $error) {
            self::assertSame('tenant_missing', $error->reason);
        }
        self::assertArrayNotHasKey('tenant', $this->stored(Logbird::recordAlone('user.sign_in_failed', ['tenant' => null, 'outcome' => 'failure'])));
        $system = Logbird::with(['tenant' => 'acct_acme', 'actor' => ['type' => 'system', 'id' => 'nightly-billing']], fn (): string => Logbird::recordAlone('report.sent'));
        self::assertSame([['type' => 'system', 'id' => 'nightly-billing'], ['id' => 'acct_acme'], ['type' => 'script']], [$this->stored($system)['actor'], $this->stored($system)['tenant'], $this->stored($system)['executor']]);
    }

    public function test_a_job_acts_for_the_person_and_tenant_that_dispatched_it(): void
    {
        Route::post('/send', function (): string {
            $cause = Logbird::recordAlone('invoice.send_requested', ['id' => 'requested']);
            Logbird::with(['context' => ['parentEventId' => $cause]], fn () => SendInvoice::dispatch('sent_ana', failFirst: true));

            return $cause;
        });
        $this->actingAs($this->user('ana', 'acct_acme'))->post('/send')->assertOk();
        // Another process, with another person's session in it, as a long-lived worker could have.
        $this->app->instance('request', Request::create('/'));
        Auth::setUser($this->user('ben', 'acct_birch'));
        Logbird::with(['tenant' => 'acct_cedar', 'actor' => null], fn () => SendInvoice::dispatch('sent_cedar'));
        $payload = (string) DB::table('jobs')->orderBy('id')->value('payload');
        self::assertStringNotContainsString('127.0.0.1', $payload, 'the address stays with the request');
        $this->work();
        self::assertSame(0, DB::table('jobs')->count());

        [$requested, $first, $retried, $cedar] = array_map($this->stored(...), ['requested', 'sent_ana_1', 'sent_ana_2', 'sent_cedar_1']);
        self::assertSame([['type' => 'user', 'id' => 'ana'], ['id' => 'acct_acme']], [$retried['actor'], $retried['tenant']]);
        self::assertSame([$requested['context']['operationId'], 'requested'], [$retried['context']['operationId'], $retried['context']['parentEventId']]);
        self::assertArrayNotHasKey('ip', $retried['context']);
        self::assertSame(['worker', 'default', SendInvoice::class, 1], [$first['executor']['type'], $first['executor']['id'], $first['executor']['name'], $first['executor']['attempt']]);
        self::assertSame([$first['executor']['jobId'], 2], [$retried['executor']['jobId'], $retried['executor']['attempt']]);
        self::assertSame(['acct_cedar', false], [$cedar['tenant']['id'], isset($cedar['actor'])], 'nothing is left from another job or session');
        self::assertNotSame($requested['context']['operationId'], $cedar['context']['operationId']);
    }

    public function test_a_job_without_a_context_borrows_none(): void
    {
        SendInvoice::dispatch('orphan');
        $payload = json_decode((string) DB::table('jobs')->value('payload'), true);
        unset($payload['logbird']);
        DB::table('jobs')->update(['payload' => json_encode($payload)]);
        Auth::setUser($this->user('ben', 'acct_birch'));
        $this->work();
        self::assertSame('absent', $this->state('orphan_1'));
        self::assertSame(['tenant_missing', 'tenant_missing'], SendInvoice::$failures);
    }

    public function test_a_job_in_the_request_does_not_change_the_request(): void
    {
        Route::post('/now', function (): string {
            try {
                SendInvoice::dispatchSync('inline', failFirst: true);
            } catch (RuntimeException) {
            }
            SendInvoice::dispatch('sync')->onConnection('sync');

            return Logbird::recordAlone('invoice.sent');
        });
        $id = $this->actingAs($this->user('ana', 'acct_acme'))->post('/now')->assertOk()->getContent();
        self::assertSame(['worker', 'ana'], [$this->stored('sync_1')['executor']['type'], $this->stored('sync_1')['actor']['id']]);
        self::assertSame(['type' => 'api'], $this->stored((string) $id)['executor']);
    }

    public function test_a_broken_resolver_does_not_stop_other_jobs(): void
    {
        Exceptions::fake();
        Logbird::resolveTenantUsing(fn () => throw new RuntimeException('no tenant table'));
        SendInvoice::dispatch('kept');
        self::assertSame(1, DB::table('jobs')->count());
        Exceptions::assertReported(RuntimeException::class);
    }

    public function test_what_a_job_carries_is_redacted(): void
    {
        Logbird::resolveActorUsing(fn ($user): ?array => $user === null ? null : ['type' => 'user', 'id' => $user->getAuthIdentifier(), 'session_token' => 'plain-session']);
        $this->actingAs($this->user('ana', 'acct_acme'));
        SendInvoice::dispatch('x');
        $payload = (string) DB::table('jobs')->value('payload');
        self::assertStringNotContainsString('plain-session', $payload);
        self::assertStringContainsString('ana', $payload);
    }

    public function test_model_changes_leave_out_hidden_and_encrypted_values(): void
    {
        $invoice = Invoice::create(['status' => 'draft', 'total' => '10', 'access_code' => 'old-code', 'bank_account' => 'old-bank', 'note' => 'x']);
        self::assertSame([], Logbird::changes($invoice));
        $invoice->update(['status' => 'sent', 'total' => '12.5', 'access_code' => 'new-code', 'bank_account' => 'new-bank', 'note' => null]);
        self::assertEqualsCanonicalizing([
            ['field' => 'status', 'before' => 'draft', 'after' => 'sent'],
            ['field' => 'total', 'before' => '10.00', 'after' => '12.50'],
            ['field' => 'access_code', 'before' => '[redacted]', 'after' => '[redacted]'],
            ['field' => 'bank_account', 'before' => '[redacted]', 'after' => '[redacted]'],
            ['field' => 'note', 'before' => 'x', 'after' => null],
        ], Logbird::changes($invoice));
    }
}

final class SendInvoice implements ShouldQueue
{
    use Dispatchable, InteractsWithQueue, Queueable;

    /** @var list<string> */
    public static array $failures = [];

    public function __construct(private readonly string $event, private readonly bool $failFirst = false) {}

    public function handle(): void
    {
        try {
            Logbird::recordAlone('invoice.emailed', ['id' => $this->event.'_'.$this->attempts()]);
        } catch (LogbirdException $error) {
            self::$failures[] = $error->reason;
            throw $error;
        }
        if ($this->failFirst && $this->attempts() === 1) {
            throw new RuntimeException('The mail server is away');
        }
    }
}
