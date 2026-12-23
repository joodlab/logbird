<?php

declare(strict_types=1);

namespace Logbird;

/** One delivery request. */
final readonly class Attempt
{
    /**
     * @param  list<Outcome>  $outcomes  One for each event, in the order sent.
     * @param  LogbirdException|null  $failure  Why at least one event is still pending.
     */
    public function __construct(public array $outcomes, public ?LogbirdException $failure, public ?int $retryAfterSeconds) {}
}
