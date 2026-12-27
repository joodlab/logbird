<?php

declare(strict_types=1);

namespace Logbird\Laravel\Console;

use Illuminate\Console\Command;
use Logbird\Laravel\Outbox;

final class RequeueCommand extends Command
{
    protected $signature = 'logbird:requeue {id* : Event ids}';

    protected $description = 'Send delivered or rejected events again, unchanged';

    public function handle(Outbox $outbox): int
    {
        /** @var list<string> $ids */
        $ids = $this->argument('id');
        $changed = $outbox->requeue($ids);
        $this->line("Requeued $changed of ".count($ids).'.');

        return $changed === count($ids) ? self::SUCCESS : self::FAILURE;
    }
}
