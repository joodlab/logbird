<?php

namespace Tests;

use App\Models\Invoice;
use Database\Seeders\DatabaseSeeder;
use Illuminate\Foundation\Testing\DatabaseMigrations;
use Illuminate\Foundation\Testing\TestCase;
use Illuminate\Support\Facades\DB;
use Logbird\Laravel\Facades\Logbird;
use Logbird\Laravel\Outbox;
use PHPUnit\Framework\Attributes\Group;
use RuntimeException;

/**
 * DatabaseMigrations and not RefreshDatabase: the second wraps each test in a transaction, and then an event recorded
 * outside your own transaction would pass here and fail in production.
 */
class BillingTest extends TestCase
{
    use DatabaseMigrations;

    /** Real accounts in Logbird outlive a test, so each run uses its own. */
    private string $run;

    protected function setUp(): void
    {
        parent::setUp();
        $this->seed(DatabaseSeeder::class);
        $this->run = bin2hex(random_bytes(4));
        DB::statement('PRAGMA foreign_keys = OFF');
        foreach (['accounts' => 'id', 'users' => 'account_id', 'invoices' => 'account_id'] as $table => $column) {
            DB::table($table)->update([$column => DB::raw("$column || '_$this->run'")]);
        }
    }

    private function as(string $name): self
    {
        $this->app['auth']->forgetGuards();

        return $this->withBasicAuth("$name@example.com", 'correct-horse');
    }

    private function invoice(string $account): Invoice
    {
        return Invoice::where('account_id', "acct_{$account}_$this->run")->sole();
    }

    /** @return list<string> */
    private function actions(): array
    {
        return DB::table('logbird_outbox')->orderBy('seq')->pluck('body')->map(fn (string $body): string => json_decode($body)->action)->all();
    }

    public function test_a_change_and_its_event_are_saved_together(): void
    {
        $invoice = $this->invoice('acme');
        $this->as('ana')->patchJson("/invoices/$invoice->id", ['status' => 'paid', 'total' => 90, 'tenant' => 'acct_birch'])->assertOk();
        $event = json_decode(DB::table('logbird_outbox')->value('body'), true);
        $this->assertSame(["acct_acme_$this->run", 'Ana'], [$event['tenant']['id'], $event['actor']['name']]);
        $this->assertEqualsCanonicalizing([['field' => 'status', 'before' => 'draft', 'after' => 'paid'], ['field' => 'total', 'before' => '120.00', 'after' => '90.00']], $event['changes']);

        Invoice::updated(fn () => throw new RuntimeException('A later step failed'));
        $this->as('ana')->patchJson("/invoices/$invoice->id", ['status' => 'void'])->assertServerError();
        $this->assertSame(['paid', ['invoice.updated']], [$invoice->fresh()->status, $this->actions()]);
    }

    public function test_another_account_gets_nothing(): void
    {
        $invoice = $this->invoice('acme');
        $this->as('ben')->patchJson("/invoices/$invoice->id", ['status' => 'void'])->assertNotFound();
        $this->as('ben')->getJson("/invoices/$invoice->id/history")->assertNotFound();
        $this->assertSame([], $this->actions());
    }

    public function test_failed_sign_ins_and_denied_reads_are_recorded(): void
    {
        $this->withBasicAuth('ana@example.com', 'wrong')->getJson('/invoices/1/history')->assertUnauthorized();
        $this->as('vic')->getJson("/invoices/{$this->invoice('acme')->id}/history")->assertForbidden();
        $this->assertSame(['user.sign_in_failed', 'invoice.history_denied'], $this->actions());
    }

    public function test_a_history_that_cannot_be_read_is_an_error(): void
    {
        config(['logbird.endpoint' => 'http://127.0.0.1:1', 'logbird.read_key' => 'fictional']);
        $this->as('ana')->getJson("/invoices/{$this->invoice('acme')->id}/history")->assertStatus(503)->assertExactJson(['error' => 'history_unavailable']);
    }

    /** The whole path through a running Logbird. Needs LOGBIRD_ENDPOINT, LOGBIRD_INGEST_KEY and LOGBIRD_READ_KEY of a disposable project. */
    #[Group('live')]
    public function test_the_history_comes_back_from_logbird(): void
    {
        if (! config('logbird.ingest_key') || ! config('logbird.read_key')) {
            $this->markTestSkipped('No Logbird project is configured.');
        }
        [$acme, $birch] = [$this->invoice('acme'), $this->invoice('birch')];
        $this->as('ana')->patchJson("/invoices/$acme->id", ['status' => 'draft', 'total' => 90])->assertOk();
        $requested = $this->as('ana')->postJson("/invoices/$acme->id/send")->assertStatus(202)->json('event');
        $this->as('ben')->patchJson("/invoices/$birch->id", ['status' => 'paid'])->assertOk();
        $this->artisan('queue:work', ['--stop-when-empty' => true, '--sleep' => 0])->assertSuccessful();
        $this->artisan('logbird:deliver')->expectsOutput('Delivered 4, rejected 0, pending 0.')->assertSuccessful();

        $history = $this->as('ana')->getJson("/invoices/$acme->id/history")->assertOk();
        $this->assertSame(['invoice.emailed', 'invoice.send_requested', 'invoice.updated'], $history->json('events.*.action'));
        [$emailed, $asked] = $history->json('events');
        $this->assertSame([$requested, $asked['context']['operationId'], 'Ana', 'worker'], [$emailed['context']['parentEventId'], $emailed['context']['operationId'], $emailed['actor']['name'], $emailed['executor']['type']]);
        $this->assertSame(['field' => 'status', 'before' => 'draft', 'after' => 'sent'], array_intersect_key($emailed['changes'][0], ['field' => 1, 'before' => 1, 'after' => 1]));
        $this->assertSame('', $asked['context']['ip'], 'the address is masked');
        $this->as('ben')->getJson("/invoices/$birch->id/history")->assertOk()->assertJsonCount(1, 'events');

        // The same record under another tenant: Logbird itself returns nothing.
        $other = fn (?string $cursor = null) => Logbird::with(['tenant' => "acct_birch_$this->run"], fn () => Logbird::history(['type' => 'invoice', 'id' => (string) $acme->id])->page(now()->subDay(), cursor: $cursor));
        $this->assertSame([], $other()->events);
        $tenant = Logbird::with(['tenant' => "acct_birch_$this->run"], fn () => Logbird::history());
        $this->assertNull($tenant->event($requested));
        $first = Logbird::with(['tenant' => "acct_acme_$this->run"], fn () => Logbird::history())->page(now()->subDay(), limit: 2);
        $this->assertCount(2, $first->events);
        $this->as('ana')->getJson("/invoices/$acme->id/history?cursor=".urlencode($first->nextCursor))->assertStatus(400)->assertExactJson(['error' => 'history_query_invalid']);

        // A lost receipt: the same bytes again do not duplicate the event. Other bytes under that id are refused.
        $this->assertSame(1, Logbird::outbox()->requeue([$requested]));
        $this->artisan('logbird:deliver')->expectsOutput('Delivered 1, rejected 0, pending 0.');
        DB::table('logbird_outbox')->where('id', $requested)->update(['state' => 'pending', 'available_at' => 0, 'body' => DB::raw("replace(body, 'send_requested', 'send_changed')")]);
        $this->artisan('logbird:deliver')->expectsOutput('Delivered 0, rejected 1, pending 0.');
        $this->artisan('logbird:status')->expectsOutput("  $requested: duplicate_id_conflict")->assertFailed();
        $this->as('ana')->getJson("/invoices/$acme->id/history")->assertJsonCount(3, 'events');

        // A wrong key leaves the event stored and visible as a problem.
        config(['logbird.ingest_key' => 'lb_ingest_fictional']);
        $this->app->forgetInstance(Outbox::class);
        $this->app->forgetInstance(\Logbird\Laravel\Logbird::class);
        Logbird::clearResolvedInstances();
        $id = Logbird::with(['tenant' => "acct_acme_$this->run"], fn () => Logbird::recordAlone('report.sent'));
        $this->artisan('logbird:deliver')->assertFailed();
        $this->assertSame(['pending', 401], array_values((array) DB::table('logbird_outbox')->where('id', $id)->first(['state', 'last_status'])));
    }
}
