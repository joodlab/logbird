<?php

use App\Models\Account;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('accounts', function (Blueprint $table): void {
            $table->string('id')->primary();
            $table->string('name');
        });
        Schema::create('users', function (Blueprint $table): void {
            $table->id();
            $table->foreignIdFor(Account::class)->constrained();
            $table->string('name');
            $table->string('email')->unique();
            $table->string('password');
            $table->string('role');
        });
        Schema::create('invoices', function (Blueprint $table): void {
            $table->id();
            $table->foreignIdFor(Account::class)->constrained();
            $table->string('number');
            $table->string('status')->default('draft');
            $table->decimal('total', 12, 2);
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

    public function down(): void
    {
        array_map(Schema::dropIfExists(...), ['jobs', 'invoices', 'users', 'accounts']);
    }
};
