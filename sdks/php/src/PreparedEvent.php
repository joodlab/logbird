<?php

declare(strict_types=1);

namespace Logbird;

/** An event as every attempt sends it. Store `body` and never rebuild it from the event. */
final readonly class PreparedEvent
{
    public function __construct(public string $id, public string $body) {}
}
