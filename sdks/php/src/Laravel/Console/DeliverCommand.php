<?php

declare(strict_types=1);

namespace Logbird\Laravel\Console;

use Illuminate\Console\Command;
use Logbird\Laravel\Outbox;

final class DeliverCommand extends Command
{
    protected $signature = 'logbird:deliver {--watch : Keep running and check for events every second}';

    protected $description = 'Send stored events to Logbird';

    private bool $stop = false;

    public function handle(Outbox $outbox): int
    {
        // Without the pcntl extension these constants do not exist. Laravel then never calls the first function.
        $this->trap(fn (): array => [SIGTERM, SIGINT], function (): void {
            // The request in progress finishes, so its receipts are kept.
            $this->stop = true;
        });
        do {
            $delivery = $outbox->deliver(fn (): bool => $this->stop);
            if ($delivery->delivered + $delivery->rejected + $delivery->pending > 0 || ! $this->option('watch')) {
                $this->line("Delivered $delivery->delivered, rejected $delivery->rejected, pending $delivery->pending.");
            }
            if ($delivery->failure !== null) {
                $this->error($delivery->failure->getMessage());
            }
            if ($this->option('watch') && ! $this->stop) {
                sleep(1);
            }
        } while ($this->option('watch') && ! $this->stop);

        return $delivery->stopped ? self::FAILURE : self::SUCCESS;
    }
}
