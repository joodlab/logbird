<?php

declare(strict_types=1);

namespace Logbird;

use JsonSerializable;
use stdClass;

final readonly class HistoryPage implements JsonSerializable
{
    /** @param  list<stdClass>  $events  As Logbird returns them. */
    public function __construct(public array $events, public ?string $nextCursor) {}

    /** @return array{events: list<stdClass>, nextCursor: string|null} */
    public function jsonSerialize(): array
    {
        return ['events' => $this->events, 'nextCursor' => $this->nextCursor];
    }
}
