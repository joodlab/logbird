<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;

class Invoice extends Model
{
    protected $guarded = [];

    protected function casts(): array
    {
        return ['total' => 'decimal:2'];
    }

    /** @return array{type: string, id: string, name: string} */
    public function auditTarget(): array
    {
        return ['type' => 'invoice', 'id' => (string) $this->id, 'name' => $this->number];
    }
}
