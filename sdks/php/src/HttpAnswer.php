<?php

declare(strict_types=1);

namespace Logbird;

use stdClass;

/** @internal */
final readonly class HttpAnswer
{
    public function __construct(public int $status, private string $body, public ?int $retryAfterSeconds) {}

    /** @return array<mixed> Empty when the answer is not a JSON object. */
    public function fields(): array
    {
        $fields = json_decode($this->body, true);

        return is_array($fields) ? $fields : [];
    }

    /** The answer as objects, so an empty JSON object stays one when it is passed on. */
    public function object(): ?stdClass
    {
        $object = json_decode($this->body);

        return $object instanceof stdClass ? $object : null;
    }

    public function errorCode(): ?string
    {
        $error = $this->fields()['error'] ?? null;
        $code = is_array($error) ? ($error['code'] ?? null) : null;

        return is_string($code) ? $code : null;
    }
}
