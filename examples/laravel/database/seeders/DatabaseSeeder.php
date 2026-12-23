<?php

namespace Database\Seeders;

use App\Models\Account;
use App\Models\Invoice;
use App\Models\User;
use Illuminate\Database\Seeder;

/** Fictional accounts. The password of every user is `correct-horse`. */
class DatabaseSeeder extends Seeder
{
    public function run(): void
    {
        $people = [['acme', 'ana', 'admin'], ['acme', 'vic', 'viewer'], ['birch', 'ben', 'admin']];
        foreach (['acme', 'birch'] as $name) {
            Account::create(['id' => "acct_$name", 'name' => ucfirst($name)]);
            Invoice::create(['account_id' => "acct_$name", 'number' => strtoupper($name).'-1', 'total' => '120.00']);
        }
        foreach ($people as [$account, $name, $role]) {
            User::create(['account_id' => "acct_$account", 'name' => ucfirst($name), 'email' => "$name@example.com", 'password' => 'correct-horse', 'role' => $role]);
        }
    }
}
