<?php

declare(strict_types=1);

namespace Logbird\Laravel;

use Logbird\LogbirdException;

/** What one run of Outbox::deliver() did. */
final readonly class Delivery
{
    /**
     * @param  int  $pending  Answers that left an event pending. An event tried twice counts twice.
     * @param  LogbirdException|null  $failure  The last failure of the run.
     * @param  bool  $stopped  A request settled nothing, so the rest was left for a later run.
     */
    public function __construct(
        public int $delivered,
        public int $rejected,
        public int $pending,
        public ?LogbirdException $failure,
        public bool $stopped,
    ) {}
}
