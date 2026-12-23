<?php

declare(strict_types=1);

namespace Logbird\Laravel\Console;

use Illuminate\Console\Command;
use Logbird\Laravel\Outbox;

final class PruneCommand extends Command
{
    protected $signature = 'logbird:prune {--days=30 : Keep delivered events this long}';

    protected $description = 'Delete old delivered events from the outbox';

    public function handle(Outbox $outbox): int
    {
        $this->line('Deleted '.$outbox->prune((int) $this->option('days')).'.');

        return self::SUCCESS;
    }
}
