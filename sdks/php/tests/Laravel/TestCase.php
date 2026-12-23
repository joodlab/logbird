<?php

declare(strict_types=1);

namespace Logbird\Tests\Laravel;

use Illuminate\Database\Schema\Blueprint;
use Illuminate\Foundation\Auth\User;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use Logbird\Laravel\Facades\Logbird;
use Logbird\Laravel\LogbirdServiceProvider;
use Logbird\Tests\StandIn;
use Orchestra\Testbench\TestCase as Testbench;

/**
 * Tables are created and dropped for each test instead of wrapping it in a transaction, because the transaction is what
 * is tested. LOGBIRD_TEST_DATABASE_URL names a disposable PostgreSQL database. Without it, a SQLite file is used.
 */
abstract class TestCase extends Testbench
{
    protected static StandIn $server;

    private static string $sqlite;

    public static function setUpBeforeClass(): void
    {
        parent::setUpBeforeClass();
        self::$server = new StandIn;
        self::$sqlite = (string) tempnam(sys_get_temp_dir(), 'logbird-sqlite-');
    }

    public static function tearDownAfterClass(): void
    {
        self::$server->stop();
        unlink(self::$sqlite);
        parent::tearDownAfterClass();
    }

    protected function setUp(): void
    {
        parent::setUp();
        self::$server->answer();
        (require __DIR__.'/../../database/migrations/2026_12_23_000000_create_logbird_outbox_table.php')->up();
        Schema::create('invoices', function (Blueprint $table): void {
            $table->id();
            $table->string('status');
            $table->decimal('total')->default(0);
            $table->string('note')->nullable();
            $table->string('access_code')->nullable();
            $table->text('bank_account')->nullable();
            $table->timestamps();
        });
        Schema::create('jobs', function (Blueprint $table): void {
            $table->id();
            $table->string('queue')->index();
            $table->longText('payload');
            $table->unsignedTinyInteger('attempts');
            $table->unsignedInteger('reserved_at')->nullable();
            $table->unsignedInteger('available_at');
            $table->unsignedInteger('created_at');
        });
    }

    protected function tearDown(): void
    {
        foreach (['logbird_outbox', 'invoices', 'jobs'] as $table) {
            Schema::dropIfExists($table);
        }
        DB::purge();
        parent::tearDown();
    }

    protected function getPackageProviders($app): array
    {
        return [LogbirdServiceProvider::class];
    }

    protected function getPackageAliases($app): array
    {
        return ['Logbird' => Logbird::class];
    }

    protected function defineEnvironment($app): void
    {
        $url = getenv('LOGBIRD_TEST_DATABASE_URL');
        $app['config']->set([
            'database.default' => 'testing',
            'database.connections.testing' => $url ? ['driver' => 'pgsql', 'url' => $url, 'charset' => 'utf8'] : ['driver' => 'sqlite', 'database' => self::$sqlite, 'busy_timeout' => 5000],
            'queue.default' => 'database',
            'queue.failed.driver' => 'null',
            'cache.default' => 'array',
            'app.key' => str_repeat('k', 32),
            'app.timezone' => 'Europe/Paris',
            'logbird.endpoint' => self::$server->url,
            'logbird.ingest_key' => 'lb_ingest_fictional',
            'logbird.read_key' => 'lb_read_fictional',
            'logbird.environment' => 'testing',
            'logbird.timeout_seconds' => 1,
        ]);
    }

    protected function user(string $id, string $tenant): User
    {
        return (new User)->setKeyType('string')->setIncrementing(false)->forceFill(['id' => $id, 'account_id' => $tenant]);
    }

    /** @return array<string, mixed> The stored JSON of an event. */
    protected function stored(string $id): array
    {
        return json_decode((string) DB::table('logbird_outbox')->where('id', $id)->value('body'), true, flags: JSON_THROW_ON_ERROR);
    }

    protected function state(string $id): string
    {
        $row = DB::table('logbird_outbox')->where('id', $id)->first();

        return $row === null ? 'absent' : $row->state;
    }

    /** @return list<string> The ids in each request the server got since `$skip`. */
    protected function sent(int $skip = 0): array
    {
        return array_map(fn (array $request): string => implode(',', array_column(json_decode($request['body'], true)['events'], 'id')), array_slice(self::$server->requests(), $skip));
    }
}
