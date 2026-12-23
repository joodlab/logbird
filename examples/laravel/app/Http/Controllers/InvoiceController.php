<?php

namespace App\Http\Controllers;

use App\Jobs\EmailInvoice;
use App\Models\Invoice;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Gate;
use Logbird\HistoryPage;
use Logbird\Laravel\Facades\Logbird;

class InvoiceController
{
    public function update(Request $request, string $id): JsonResponse
    {
        $input = $request->validate(['status' => ['required_without:total', 'in:draft,sent,paid,void'], 'total' => ['numeric', 'min:0']]);

        return DB::transaction(function () use ($request, $id, $input): JsonResponse {
            $invoice = $this->find($request, $id, lock: true);
            $invoice->update($input);
            $event = Logbird::record('invoice.updated', [
                'targets' => [$invoice->auditTarget()],
                'changes' => Logbird::changes($invoice),
            ]);

            return response()->json(['invoice' => $invoice, 'event' => $event]);
        });
    }

    public function send(Request $request, string $id): JsonResponse
    {
        return DB::transaction(function () use ($request, $id): JsonResponse {
            $invoice = $this->find($request, $id, lock: true);
            $event = Logbird::record('invoice.send_requested', ['targets' => [$invoice->auditTarget()]]);
            // The job starts only after the commit, for the same user and tenant, with this event as its cause.
            Logbird::with(['context' => ['parentEventId' => $event]], fn () => EmailInvoice::dispatch($invoice)->afterCommit());

            return response()->json(['event' => $event], 202);
        });
    }

    public function history(Request $request, string $id): HistoryPage
    {
        $invoice = $this->find($request, $id);
        if (Gate::denies('view-history')) {
            Logbird::recordAlone('invoice.history_denied', ['outcome' => 'denied', 'targets' => [$invoice->auditTarget()]]);
            abort(403);
        }

        return Logbird::history(['type' => 'invoice', 'id' => (string) $invoice->id])
            ->page(from: $invoice->created_at, cursor: $request->string('cursor')->toString() ?: null);
    }

    /** Another account's invoice is a 404. */
    private function find(Request $request, string $id, bool $lock = false): Invoice
    {
        $invoices = $request->user()->account->invoices();

        return ($lock ? $invoices->lockForUpdate() : $invoices)->findOrFail($id);
    }
}
