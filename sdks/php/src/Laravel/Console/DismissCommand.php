<?php

declare(strict_types=1);

namespace Logbird\Laravel\Console;

use Illuminate\Console\Command;
use Logbird\Laravel\Outbox;

final class DismissCommand extends Command
{
    protected $signature = 'logbird:dismiss {id* : Event ids} {--reason= : Why these events will not reach Logbird}';

    protected $description = 'Accept that rejected events will not reach Logbird';

    public function handle(Outbox $outbox): int
    {
        /** @var list<string> $ids */
        $ids = $this->argument('id');
        $reason = $this->option('reason');
        if (! is_string($reason) || trim($reason) === '') {
            $this->error('Give a --reason.');

            return self::INVALID;
        }
        $changed = $outbox->dismiss($ids, $reason);
        $this->line("Dismissed $changed of ".count($ids).'.');

        return $changed === count($ids) ? self::SUCCESS : self::FAILURE;
    }
}
