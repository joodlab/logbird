<?php

declare(strict_types=1);

namespace Logbird;

use RuntimeException;
use Throwable;

/** Its message never contains event content, a key or a response body. */
final class LogbirdException extends RuntimeException
{
    /**
     * @param  string  $reason  A stable code, such as `event_too_large`.
     * @param  int|null  $status  The HTTP status Logbird answered with, if it answered.
     * @param  string|null  $serverCode  The error code in that answer.
     */
    public function __construct(
        public readonly string $reason,
        string $message,
        public readonly ?int $status = null,
        public readonly ?string $serverCode = null,
        ?Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }
}
