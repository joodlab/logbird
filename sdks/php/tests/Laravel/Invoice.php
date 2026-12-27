<?php

declare(strict_types=1);

namespace Logbird\Tests\Laravel;

use Illuminate\Database\Eloquent\Model;

/**
 * @property int $id
 * @property string $status
 */
final class Invoice extends Model
{
    protected $guarded = [];

    protected $hidden = ['access_code'];

    protected function casts(): array
    {
        return ['total' => 'decimal:2', 'bank_account' => 'encrypted'];
    }
}
