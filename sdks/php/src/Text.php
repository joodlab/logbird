<?php

declare(strict_types=1);

namespace Logbird;

/** @internal Logbird counts text in UTF-16 code units, as JavaScript does. */
final class Text
{
    public static function utf16Length(string $value): int
    {
        return intdiv(strlen(mb_convert_encoding($value, 'UTF-16LE', 'UTF-8')), 2);
    }

    /** Whether the text has more than `$limit` UTF-16 code units. A UTF-8 string never has fewer bytes than that. */
    public static function exceeds(string $value, int $limit): bool
    {
        return strlen($value) > $limit && self::utf16Length($value) > $limit;
    }

    /** An event id for one that has none: a UUIDv7. */
    public static function uuid(): string
    {
        $bytes = substr(pack('J', (int) (microtime(true) * 1000)), 2).random_bytes(10);
        $bytes[6] = chr((ord($bytes[6]) & 0x0F) | 0x70);
        $bytes[8] = chr((ord($bytes[8]) & 0x3F) | 0x80);

        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($bytes), 4));
    }
}
