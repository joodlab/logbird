# Laravel example

A small billing API with an audit trail, built on [Logbird for PHP](../../sdks/php/README.md). All accounts and people are
fictional.

| What | Where |
| --- | --- |
| A change and its event in one transaction | `InvoiceController::update` |
| A queued job that acts for the same user and tenant | `InvoiceController::send`, `EmailInvoice` |
| Failed sign-ins and denied reads | `AppServiceProvider`, `InvoiceController::history` |
| A history limited to the user's account | `InvoiceController::history` |
| Delivery every ten seconds | `routes/console.php` |

## Run it

You need PHP 8.3 with `pdo_sqlite`, Composer, and a Logbird project with an ingest key and a read key.

```sh
cd examples/laravel
composer install
cp .env.example .env        # add the endpoint and the two keys
php artisan key:generate
php artisan vendor:publish --tag=logbird-migrations
touch database/database.sqlite
php artisan migrate --seed
php artisan serve --port=4740
```

In a second terminal, change an invoice, email it and send the events:

```sh
B=http://127.0.0.1:4740
curl -u ana@example.com:correct-horse -X PATCH $B/invoices/1 -d total=90
curl -u ana@example.com:correct-horse -X POST $B/invoices/1/send
php artisan queue:work --stop-when-empty
php artisan logbird:deliver
curl -u ana@example.com:correct-horse $B/invoices/1/history
```

The history lists `invoice.emailed`, `invoice.send_requested` and `invoice.updated`. Vic (`vic@example.com`) works for the same
account but gets a 403. Ben (`ben@example.com`) works for another account and gets a 404.

In production, run `php artisan schedule:work` or a cron entry for `schedule:run`, and a queue worker.

## Tests

```sh
touch /tmp/billing-test.sqlite
DB_DATABASE=/tmp/billing-test.sqlite vendor/bin/phpunit
```

The tests delete everything in that database. The last one also needs `LOGBIRD_ENDPOINT`, `LOGBIRD_INGEST_KEY` and
`LOGBIRD_READ_KEY` of a disposable project, because it sends events and reads them back. Without them it is skipped.
