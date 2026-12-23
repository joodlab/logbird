<?php

declare(strict_types=1);

namespace Logbird;

/** @internal Reads what an ingest answer says about each event. An event it does not clearly name stays pending. */
final class Receipt
{
    /**
     * @param  list<string>  $ids  The ids sent, in order.
     * @return list<Outcome>
     */
    public static function outcomes(HttpAnswer $answer, array $ids): array
    {
        $partial = $answer->status === 503;
        $fields = $answer->fields();
        if ($partial) {
            $known = in_array($answer->errorCode(), ['ingest_pending', 'ingest_unavailable'], true);
            $fields = $known && is_array($fields['error']['details'] ?? null) ? $fields['error']['details'] : [];
        }
        $rejected = self::rejected($fields['rejected'] ?? null, $ids);
        $delivered = self::delivered($fields, $ids, $rejected, $partial);
        $warnings = [];
        foreach (is_array($fields['warnings'] ?? null) ? $fields['warnings'] : [] as $warning) {
            $index = is_array($warning) ? ($warning['index'] ?? null) : null;
            if (is_int($index) && isset($delivered[$index])) {
                $code = $warning['code'] ?? null;
                $warnings[$index][] = is_string($code) && preg_match('/^[a-z][a-z0-9_]{0,63}$/D', $code) === 1 ? $code : 'adjusted';
            }
        }

        return array_map(fn (int $index): Outcome => match (true) {
            isset($delivered[$index]) => new Outcome(EventState::Delivered, warnings: $warnings[$index] ?? []),
            // Logbird stopped before it checked this event, so the answer says nothing about it.
            ! isset($rejected[$index]) || $rejected[$index] === 'unverified_after_parse_failure' => new Outcome(EventState::Pending),
            default => new Outcome(EventState::Rejected, $rejected[$index]),
        }, array_keys($ids));
    }

    /**
     * @param  list<string>  $ids
     * @return array<int, string>
     */
    private static function rejected(mixed $entries, array $ids): array
    {
        $rejected = [];
        foreach (is_array($entries) ? $entries : [] as $entry) {
            $index = is_array($entry) ? ($entry['index'] ?? null) : null;
            if (is_int($index) && isset($ids[$index]) && ! isset($rejected[$index]) && is_string($entry['reason'] ?? null)) {
                $code = $entry['code'] ?? null;
                $rejected[$index] = is_string($code) && preg_match('/^[a-z][a-z0-9_]{0,63}$/D', $code) === 1 ? $code : 'unknown';
            }
        }

        return $rejected;
    }

    /**
     * The positions the answer confirms. An answer that contradicts itself confirms none: losing a receipt costs a
     * retry, and a wrong one costs an event.
     *
     * @param  array<mixed>  $fields
     * @param  list<string>  $ids
     * @param  array<int, string>  $rejected
     * @return array<int, true>
     */
    private static function delivered(array $fields, array $ids, array $rejected, bool $partial): array
    {
        $accepted = $fields['ids'] ?? null;
        if (! is_array($accepted) || ! array_is_list($accepted) || ($fields['accepted'] ?? null) !== count($accepted)
            || ! is_array($fields['rejected'] ?? null) || count($fields['rejected']) !== count($rejected)) {
            return [];
        }
        $open = [];
        if ($partial) {
            [$indices, $eventIds] = [$fields['indices'] ?? null, $fields['eventIds'] ?? null];
            if (! is_array($indices) || ! is_array($eventIds) || count($indices) !== count($eventIds)) {
                return [];
            }
            foreach ($indices as $position => $index) {
                if (! is_int($index) || ! isset($ids[$index]) || $ids[$index] !== ($eventIds[$position] ?? null) || isset($open[$index]) || isset($rejected[$index])) {
                    return [];
                }
                $open[$index] = true;
            }
            if (count($accepted) + count($rejected) + count($open) !== count($ids)) {
                return [];
            }
        }
        // Ids are unique in a request from the outbox. When a caller repeats one, a receipt must cover every copy.
        $confirmed = [];
        $candidates = array_diff_key($ids, $rejected, $open);
        foreach ($accepted as $id) {
            $positions = is_string($id) ? array_keys($candidates, $id, true) : [];
            if ($positions === []) {
                return [];
            }
            if (count($positions) === count(array_keys($accepted, $id, true))) {
                $confirmed += array_fill_keys($positions, true);
            }
        }

        return $confirmed;
    }
}
