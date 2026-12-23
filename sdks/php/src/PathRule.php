<?php

declare(strict_types=1);

namespace Logbird;

/** @internal One segment of the redaction paths, as a tree. */
final class PathRule
{
    /** @var array<string, PathRule> By `=` and the name of the key, or `*` for any key. */
    public array $children = [];

    public bool $redact = false;

    public bool $keep = false;
}
