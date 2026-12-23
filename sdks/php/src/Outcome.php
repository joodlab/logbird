<?php

declare(strict_types=1);

namespace Logbird;

/** What one delivery attempt established for one event. */
final readonly class Outcome
{
    /**
     * @param  string|null  $code  Why the event was rejected.
     * @param  list<string>  $warnings  What Logbird adjusted in a delivered event: a warning code, or `adjusted`.
     */
    public function __construct(public EventState $state, public ?string $code = null, public array $warnings = []) {}
}
