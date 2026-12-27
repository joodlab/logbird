<?php

use App\Http\Controllers\InvoiceController;
use Illuminate\Support\Facades\Route;

Route::middleware('auth.basic.once')->controller(InvoiceController::class)->group(function (): void {
    Route::patch('/invoices/{id}', 'update');
    Route::post('/invoices/{id}/send', 'send');
    Route::get('/invoices/{id}/history', 'history');
});
