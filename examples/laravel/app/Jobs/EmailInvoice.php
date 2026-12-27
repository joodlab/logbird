<?php

namespace App\Jobs;

use App\Models\Invoice;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Queue\Queueable;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Logbird\Laravel\Facades\Logbird;

class EmailInvoice implements ShouldQueue
{
    use Queueable;

    public int $tries = 3;

    public function __construct(private readonly Invoice $invoice) {}

    public function handle(): void
    {
        DB::transaction(function (): void {
            $this->invoice->update(['status' => 'sent']);
            Logbird::record('invoice.emailed', [
                'targets' => [$this->invoice->auditTarget()],
                'changes' => Logbird::changes($this->invoice),
            ]);
        });
        // Stands in for the mail provider.
        Log::info("Emailed invoice {$this->invoice->number}");
    }
}
