<?php

declare(strict_types=1);

namespace Logbird;

use DateTimeImmutable;
use DateTimeInterface;
use DateTimeZone;
use JsonException;

/** Fixes an event's id, time and redacted JSON once, so that every attempt sends the same bytes. */
final readonly class EventPreparer
{
    private const MAX_EVENT_BYTES = 256 * 1024;

    private const MAX_ID_LENGTH = 256;

    /** JSON objects of the envelope. An empty PHP array would be sent as a list. */
    private const OBJECTS = ['actor', 'impersonator', 'executor', 'tenant', 'context', 'metadata'];

    public function __construct(private Redactor $redactor = new Redactor) {}

    /**
     * @param  array<string, mixed>  $event
     *
     * @throws LogbirdException `event_invalid` or `event_too_large` for an event Logbird would refuse for its id, its
     *                          size or a missing action.
     */
    public function prepare(array $event): PreparedEvent
    {
        $id = $event['id'] ?? Text::uuid();
        $id = is_string($id) ? preg_replace('/^[\s\p{Z}\x{FEFF}]+|[\s\p{Z}\x{FEFF}]+$/Du', '', $id) : null;
        if ($id === null || $id === '' || str_contains($id, "\0") || Text::exceeds($id, self::MAX_ID_LENGTH)) {
            throw new LogbirdException('event_invalid', 'The event id must be UTF-8 text of 1 to 256 characters.');
        }
        $action = $event['action'] ?? null;
        if (! is_string($action) || trim($action) === '') {
            throw new LogbirdException('event_invalid', 'The event needs an action.');
        }
        $occurredAt = $event['occurredAt'] ?? new DateTimeImmutable;
        if ($occurredAt instanceof DateTimeInterface) {
            $occurredAt = self::time($occurredAt);
        }
        foreach (self::OBJECTS as $field) {
            if (($event[$field] ?? null) === []) {
                unset($event[$field]);
            }
        }
        $event = array_filter($event, static fn (mixed $value): bool => $value !== null);
        try {
            $body = $this->redactor->redact(['id' => $id, 'action' => $action, 'occurredAt' => $occurredAt] + $event);
        } catch (JsonException $error) {
            throw new LogbirdException('event_invalid', 'The event cannot be written as JSON: '.$error->getMessage().'.');
        }
        if (strlen($body) > self::MAX_EVENT_BYTES) {
            throw new LogbirdException('event_too_large', 'The event is larger than 256 KiB.');
        }

        return new PreparedEvent($id, $body);
    }

    /** ISO 8601 in UTC with milliseconds, which is what Logbird keeps. */
    public static function time(DateTimeInterface $time): string
    {
        return DateTimeImmutable::createFromInterface($time)->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
    }
}
