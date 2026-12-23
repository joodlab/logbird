<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function getConnection(): ?string
    {
        return config('logbird.connection');
    }

    public function up(): void
    {
        Schema::connection($this->getConnection())->create(config('logbird.table'), function (Blueprint $table): void {
            // Times are milliseconds since 1970, so no time zone can change them.
            $table->bigIncrements('seq');
            $table->string('id', 256)->unique();
            // The exact JSON text that every attempt sends. Never updated.
            $table->longText('body');
            $table->unsignedInteger('bytes');
            $table->unsignedBigInteger('created_at');
            $table->string('state', 16)->default('pending');
            // When the event may be sent next. While lease_token is set, when that lease ends.
            $table->unsignedBigInteger('available_at');
            $table->string('lease_token', 36)->nullable();
            $table->unsignedInteger('attempts')->default(0);
            $table->unsignedBigInteger('last_attempt_at')->nullable();
            $table->string('last_error', 64)->nullable();
            $table->unsignedSmallInteger('last_status')->nullable();
            $table->unsignedBigInteger('settled_at')->nullable();
            $table->text('warnings')->nullable();
            $table->string('reject_code', 64)->nullable();
            $table->unsignedBigInteger('resolved_at')->nullable();
            $table->string('corrected_by', 256)->nullable();
            $table->text('dismiss_reason')->nullable();
            $table->index(['state', 'available_at', 'seq']);
            $table->index(['state', 'settled_at', 'seq']);
        });
    }

    public function down(): void
    {
        Schema::connection($this->getConnection())->dropIfExists(config('logbird.table'));
    }
};
