<?php

declare(strict_types=1);

namespace Logbird\Laravel\Console;

use Illuminate\Console\Command;
use Logbird\Laravel\Outbox;

final class StatusCommand extends Command
{
    protected $signature = 'logbird:status {--json : Print the logbird.capture-health.v1 report}';

    protected $description = 'Show undelivered and rejected events. Fails when the status is critical';

    public function handle(Outbox $outbox): int
    {
        $health = $outbox->health();
        if ($this->option('json')) {
            $this->line(json_encode($health, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES));
        } else {
            $this->line("Status: {$health['status']}");
            $this->line("Pending: {$health['pending']['count']}");
            foreach ($health['pending']['failures'] as $failure) {
                $this->line("  {$failure['code']}".($failure['status'] === null ? '' : " (HTTP {$failure['status']})").": {$failure['count']}");
            }
            $this->line("Rejected: {$health['rejected']['unresolved']}");
            foreach ($outbox->rejected(20) as $event) {
                $this->line("  {$event['id']}: {$event['code']}");
            }
        }

        return $health['status'] === 'critical' ? self::FAILURE : self::SUCCESS;
    }
}
