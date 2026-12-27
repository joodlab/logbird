# Logbird for PHP and Laravel

Records who did what to which record. In Laravel, each event is saved in the database transaction of the change it
describes and sent to Logbird afterwards. If the transaction rolls back, there is no event. If Logbird is away, the event
waits and is sent again with the same id and the same bytes.

Needs PHP 8.3 with `curl` and `mbstring`. The Laravel integration needs Laravel 13. Tested with PHP 8.4, Laravel 13, and
PostgreSQL 18 and SQLite. MySQL and MariaDB are not tested.

[`examples/laravel`](../../examples/laravel/README.md) is a complete app to copy from.

## Install

The package is not on Packagist. With this repository checked out at `../logbird`:

```sh
composer config repositories.logbird path ../logbird/sdks/php
composer require logbird/logbird:@dev
php artisan vendor:publish --tag=logbird-migrations
php artisan migrate
```

Set the server's environment:

```sh
LOGBIRD_ENDPOINT=https://audit.example.com
LOGBIRD_INGEST_KEY=lb_ingest_…
LOGBIRD_READ_KEY=lb_read_…       # only to show history in your app
```

Never put a key in frontend code. For the other settings, run `php artisan vendor:publish --tag=logbird-config`.

## Say who acts

The actor is the signed-in user. In a multi-tenant app, say in a service provider how to find the tenant:

```php
use Logbird\Laravel\Facades\Logbird;

Logbird::resolveTenantUsing(fn () => Auth::user()?->account_id);
```

Use the signed-in user or your tenancy package, never request input. After this, recording an event without a known tenant
throws `tenant_missing`. Pass `'tenant' => null` for an event that belongs to none, such as a failed sign-in.

The default actor has a type and an id. `Logbird::resolveActorUsing(fn (?User $user) => …)` returns another description.

## Record events

```php
DB::transaction(function () use ($invoice) {
    $invoice->update(['status' => 'sent']);

    Logbird::record('invoice.updated', [
        'targets' => [['type' => 'invoice', 'id' => (string) $invoice->id]],
        'changes' => Logbird::changes($invoice),
    ]);
});
```

- `record` throws `transaction_required` outside a transaction. Use `recordAlone` for something that changed no data, such
  as a denied request.
- Do not catch what `record` throws inside the transaction. The change would commit without its event.
- `changes` lists the last update of a model. Hidden and encrypted attributes are listed without their values.
- The event gets the environment, the request's address and browser, and one `operationId` for the whole request. A field
  you pass replaces the one from the context.
- If you choose an event's `id`, choose its `occurredAt` too. The same id with other content throws `id_conflict`.

The outbox must be in the database that holds your business data. If that is not the default connection, set
`LOGBIRD_DB_CONNECTION`.

## Queued jobs

A job records events for the actor, tenant and operation that dispatched it, with the job as `executor`. Its id stays the
same on every attempt. A job never uses the worker's own signed-in user. To name the event that caused the job:

```php
$event = Logbird::record('invoice.send_requested', [...]);
Logbird::with(['context' => ['parentEventId' => $event]], fn () => EmailInvoice::dispatch($invoice)->afterCommit());
```

Without `afterCommit()` Laravel can start the job although the transaction rolls back.

A scheduled command has no signed-in user. Name the actor and tenant yourself:

```php
Logbird::with(['actor' => ['type' => 'system', 'id' => 'nightly-billing'], 'tenant' => $account->id], fn () => ...);
```

## Secrets

Events are redacted before they are stored, and so is what jobs carry. Passwords, tokens and similar keys are replaced at any
depth, and so are private keys, credentials in URLs, JWTs, API keys and card numbers inside text. A text longer than 65,536
characters is not searched. Email addresses, phone numbers, IBANs and IPv4 addresses stay unless you turn their rules on:

```php
// config/logbird.php
'redaction' => ['addKeys' => ['passport'], 'paths' => ['metadata.guest.notes'], 'values' => ['email' => true]],
```

Ids of actors, tenants and records are never redacted. Do not use a secret or an email address as an id.

## Run it in production

Deliver from one place, with the ingest key only there. Either keep a process running under Supervisor or systemd:

```sh
php artisan logbird:deliver --watch
```

Restart it on every deploy, as you do for queue workers. It stops after the request in progress when it gets `SIGTERM`, and
exits with an error when the database is lost, so let the supervisor restart it. Finishing the request needs the `pcntl`
extension. Without it the process stops at once, and its events are sent again after a minute. Or use Laravel's scheduler:

```php
Schedule::command('logbird:deliver')->everyTenSeconds()->withoutOverlapping(5);
Schedule::command('logbird:prune')->daily(); // deletes delivered events after 30 days
```

Several processes can deliver at once. Keep the clocks of their servers in step.

| Logbird's answer | The event |
| --- | --- |
| Stored | `delivered`, with any warnings |
| Refused, with a reason | `rejected`. It is not sent again on its own. |
| Not named, a timeout, `429` or `5xx` | Stays `pending`. Sent again after `Retry-After`, or after 1 second to 5 minutes. |
| `401`, `403`, `404` or a redirect | Stays `pending` in the same way, and the status turns critical. |

Alert on `php artisan logbird:status`, which exits with 1 when events are rejected or refused, when nothing delivers, or
when the oldest event waited 30 minutes. `--json` prints the `logbird.capture-health.v1` report. If the command itself
fails, the state is unknown. It cannot see an action that your code never recorded.

For rejected events:

```sh
php artisan logbird:requeue <id>                      # send it again unchanged, after a fix in Logbird
php artisan logbird:dismiss <id> --reason="Test data"  # accept that it will not reach Logbird
```

```php
// Send a corrected copy.
Logbird::outbox()->correct($id, fn (array $event) => ['description' => 'Fixed'] + $event);
```

A corrected copy gets a new id and names the original in `context.parentEventId`.

## Show history in your app

```php
public function history(Request $request, Invoice $invoice)
{
    Gate::authorize('view-history', $invoice);

    return Logbird::history(['type' => 'invoice', 'id' => (string) $invoice->id])
        ->page(from: $invoice->created_at, cursor: $request->query('cursor'));
}
```

It returns `events` and `nextCursor`. The tenant is the current one, and Logbird enforces it: each read uses a token that
sees only that tenant and record. The key and the token stay on your server. Check yourself that the user may see the
record. Addresses, browsers and email addresses are hidden unless you change `history_mask`.

`->event($id)` returns one event with its causes, or null. A failed read throws `history_unavailable`, `request_failed` or
`request_timeout`, and a bad cursor throws `history_query_invalid`. Do not show these as an empty history.

## Without Laravel

Store the prepared body with your change, then send it from another process until an outcome settles it:

```php
$event = (new Logbird\EventPreparer)->prepare(['action' => 'invoice.sent', 'tenant' => ['id' => $tenantId]]);
// INSERT $event->id and $event->body in your transaction.

$attempt = (new Logbird\Client($endpoint, $ingestKey))->deliver([$event]);
$attempt->outcomes[0]->state; // EventState::Delivered, Rejected or Pending
```

`Logbird\History` reads one tenant's history in the same way as above.

## Tests

```sh
composer install
composer test
composer analyse
```

They need the `pdo_sqlite` extension and this repository around the package. The test of several processes needs `pcntl` and
`posix` too, and is skipped without them. One test checks that `Logbird\Http::VERSION` is the version in the root
`package.json`, so change both together.

The Laravel tests use a SQLite file. Set `LOGBIRD_TEST_DATABASE_URL` to a disposable PostgreSQL database to use that
instead: they create and drop `logbird_outbox`, `invoices` and `jobs` in it.

In your own tests, `RefreshDatabase` wraps each test in a transaction, so `record` cannot notice there that yours is missing.
Use `DatabaseMigrations` for tests of what you record.
