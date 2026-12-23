<?php

declare(strict_types=1);

namespace Logbird;

use JsonException;
use SensitiveParameter;
use stdClass;

/**
 * Writes an event as JSON without its secrets. It follows the rules of the TypeScript and .NET SDKs and runs against
 * their shared fixture. Actor, tenant, target, record and correlation ids are never redacted: a redacted id would merge
 * every identity into one.
 */
final class Redactor
{
    public const DEFAULT_SECRET_KEYS = '/passw(or)?d|secret|token|otp|api[-_]?key|authorization|cookie|credential|private[-_]?key/i';

    /** The built-in value rules and whether each is on by default. They run in this order. */
    private const DETECTORS = [
        'privateKey' => true,
        'urlCredentials' => true,
        'authorization' => true,
        'jwt' => true,
        'apiKey' => true,
        'paymentCard' => true,
        'email' => false,
        'phone' => false,
        'iban' => false,
        'ipv4' => false,
    ];

    private const IDENTITY = [
        'top' => ['id', 'action'],
        'actor' => ['id', 'type'],
        'impersonator' => ['id'],
        'executor' => ['id', 'type', 'jobId', 'attempt'],
        'tenant' => ['id'],
        'target' => ['id', 'type'],
        'record' => ['type', 'id', 'version'],
        'commit' => ['state', 'id'],
        'context' => ['operationId', 'parentEventId', 'requestId', 'traceId'],
    ];

    /** Objects whose identity fields stay when a rule matches the object itself. */
    private const PROTECTED = [
        'top' => ['actor' => 'actor', 'impersonator' => 'impersonator', 'executor' => 'executor', 'tenant' => 'tenant', 'targets' => 'targets', 'context' => 'context'],
        'change' => ['record' => 'record', 'commit' => 'commit'],
    ];

    /** Longer strings are not scanned. Rules on their keys still apply. */
    private const MAX_VALUE_LENGTH = 65_536;

    private const URL_CREDENTIALS = '~(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]*://[^\x00-\x20:/?#<>"\']*:)[^\x00-\x20/?#<>"\']+@~';

    private const AUTHORIZATION = '~(?<![A-Za-z0-9_-])((?:proxy-)?authorization["\']?[ \t]*[:=][ \t]*(?:["\'][ \t]*)?)?(bearer|basic)[ \t]+~i';

    private const JWT = '~(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])~';

    private const API_KEY = '~(?<![A-Za-z0-9_-])(?:(?:lb|tm)_(?:read|ingest)_(?:[A-Za-z0-9]{48}|[A-Za-z0-9]{32})|gh[opusr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}|npm_[A-Za-z0-9]{36}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{20,}|(?:xox[abprs]|xapp)-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35})(?![A-Za-z0-9_])~';

    private const EMAIL = '~(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){1,8}([A-Za-z]{2,63})(?![A-Za-z0-9_-]|\.[A-Za-z0-9])~';

    private const PHONE = '~(?<![A-Za-z0-9_+])\+[1-9](?:[ -]?[0-9]){7,}(?![0-9])~';

    private const IBAN = '~(?<![A-Za-z0-9_])[A-Za-z]{2}[0-9]{2}(?:[A-Za-z0-9]{11,30}|(?: [A-Za-z0-9]{4}){2,7} [A-Za-z0-9]{1,4})(?![A-Za-z0-9_])~';

    private const IPV4 = '~(?<![A-Za-z0-9_.])(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(?![A-Za-z0-9_]|\.[0-9])~';

    /** SWIFT IBAN Registry, release 103 (September 2026): the registered length of each country. */
    private const IBAN_LENGTHS = 'AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27 DK18 DO28 EE20 EG29 '
        .'ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 '
        .'LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 PS29 PT25 QA29 RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 '
        .'SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30';

    /** @var list<string> */
    private readonly array $addKeys;

    /** @var list<string> */
    private readonly array $detectors;

    private readonly PathRule $rules;

    /**
     * Every option is a string or an array, so all of them fit in a cached Laravel configuration.
     *
     * @param  string  $keys  A pattern for the keys whose values are replaced, at any depth.
     * @param  list<string>  $addKeys  More text to look for in keys, in any ASCII case.
     * @param  string|null  $changeFields  A pattern for the change fields whose values are replaced. By default `$keys`
     *                                     and `$addKeys`, on the whole name and on each part between dots.
     * @param  list<string>  $paths  Event paths to replace, such as `metadata.guest.notes`. `*` is any one key or index.
     * @param  list<string>  $keepPaths  Event paths exempt from the key and value rules.
     * @param  array<string, bool>|false  $values  Turns value rules on or off by name (`email`, `phone`, `iban` and
     *                                             `ipv4` are off by default), or `false` to turn all of them off.
     * @param  array<string, string|null>  $patterns  Your own value patterns, each with its replacement.
     */
    public function __construct(
        private readonly string $keys = self::DEFAULT_SECRET_KEYS,
        array $addKeys = [],
        private readonly ?string $changeFields = null,
        array $paths = [],
        array $keepPaths = [],
        private readonly string $replacement = '[redacted]',
        array|false $values = [],
        private readonly array $patterns = [],
    ) {
        foreach (array_filter([$keys, $changeFields, ...array_keys($patterns)], is_string(...)) as $pattern) {
            if (@preg_match($pattern, '') === false) {
                throw new LogbirdException('redaction_options_invalid', 'A redaction pattern is not a valid regular expression.');
            }
        }
        if ($values !== false && ($unknown = array_diff_key($values, self::DETECTORS)) !== []) {
            throw new LogbirdException('redaction_options_invalid', 'Unknown redaction rule: '.implode(', ', array_keys($unknown)).'.');
        }
        $this->addKeys = array_map(strtolower(...), $addKeys);
        $this->detectors = $values === false ? [] : array_keys(array_filter([...self::DETECTORS, ...$values]));
        $this->rules = new PathRule;
        foreach ($paths as $path) {
            $this->rule($path)->redact = true;
        }
        foreach ($keepPaths as $path) {
            $this->rule($path)->keep = true;
        }
    }

    private function rule(string $path): PathRule
    {
        $rule = $this->rules;
        foreach (self::segments($path) as $segment) {
            $rule = $rule->children[$segment] ??= new PathRule;
        }

        return $rule;
    }

    /**
     * @param  array<string, mixed>  $event
     *
     * @throws JsonException when the event cannot be written as JSON.
     * @throws LogbirdException when an id holds an object or a pattern fails.
     */
    public function redact(#[SensitiveParameter] array $event): string
    {
        // Encoding first applies jsonSerialize(), casts and hidden model attributes, so the rules see what is sent.
        $tree = json_decode(json_encode((object) $event, JSON_THROW_ON_ERROR), flags: JSON_THROW_ON_ERROR);

        return json_encode($this->children($tree, 'top', false, false, [$this->rules]), JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }

    /**
     * @param  stdClass|list<mixed>  $node
     * @param  string  $level  What the node is in the envelope, or `nested`.
     * @param  bool  $whole  A rule matched the node itself, so everything but its identity fields is replaced.
     * @param  bool  $changed  The node is a change whose field a rule matched.
     * @param  list<PathRule>  $rules
     * @return stdClass|list<mixed>
     */
    private function children(stdClass|array $node, string $level, bool $whole, bool $changed, array $rules): stdClass|array
    {
        if (is_array($node)) {
            $out = [];
            foreach ($node as $index => $value) {
                $out[] = $this->item((string) $index, $value, $level, $whole, $rules);
            }

            return $out;
        }
        $out = new stdClass;
        foreach (get_object_vars($node) as $key => $value) {
            $out->{$key} = $this->member((string) $key, $value, $level, $whole, $changed, $rules);
        }

        return $out;
    }

    /** @param  list<PathRule>  $rules */
    private function item(string $index, mixed $value, string $level, bool $whole, array $rules): mixed
    {
        $rules = self::below($rules, $index);
        $matched = $this->matches($index, $whole, $rules);
        if ($level === 'targets' && $value instanceof stdClass) {
            return $this->children($value, 'target', $matched, false, $rules);
        }
        if ($matched) {
            return $this->replacement;
        }
        if ($level === 'changes' && $value instanceof stdClass) {
            $field = $value->field ?? null;

            return $this->children($value, 'change', false, is_string($field) && $this->matchesChangeField($field), $rules);
        }

        return $this->value($value, $rules);
    }

    /** @param  list<PathRule>  $rules */
    private function member(string $key, mixed $value, string $level, bool $whole, bool $changed, array $rules): mixed
    {
        if (in_array($key, self::IDENTITY[$level] ?? [], true)) {
            // An object here would carry its content past every rule.
            if (is_array($value) || $value instanceof stdClass) {
                throw new LogbirdException('redaction_identifier_invalid', 'An id or type must be text or a number.');
            }

            return $value;
        }
        $rules = self::below($rules, $key);
        $matched = $this->matches($key, $whole || ($changed && ($key === 'before' || $key === 'after')), $rules);
        $protected = self::PROTECTED[$level][$key] ?? null;
        if ($protected !== null && ($protected === 'targets' ? is_array($value) : $value instanceof stdClass)) {
            return $this->children($value, $protected, $matched, false, $rules);
        }
        if ($matched) {
            return $this->replacement;
        }
        if ($level === 'top' && $key === 'changes' && is_array($value)) {
            return $this->children($value, 'changes', false, false, $rules);
        }

        return $this->value($value, $rules);
    }

    /** @param  list<PathRule>  $rules */
    private function value(mixed $value, array $rules): mixed
    {
        if (is_array($value) || $value instanceof stdClass) {
            return $this->children($value, 'nested', false, false, $rules);
        }

        return is_string($value) && ! self::kept($rules) ? $this->scan($value) : $value;
    }

    /** @param  list<PathRule>  $rules */
    private function matches(string $key, bool $matched, array $rules): bool
    {
        foreach ($rules as $rule) {
            $matched = $matched || $rule->redact;
        }

        return $matched || (! self::kept($rules) && $this->matchesKey($key));
    }

    /** @param  list<PathRule>  $rules */
    private static function kept(array $rules): bool
    {
        foreach ($rules as $rule) {
            if ($rule->keep) {
                return true;
            }
        }

        return false;
    }

    private function matchesKey(string $key): bool
    {
        if (self::test($this->keys, $key)) {
            return true;
        }
        foreach ($this->addKeys as $text) {
            if (str_contains(strtolower($key), $text)) {
                return true;
            }
        }

        return false;
    }

    private function matchesChangeField(string $field): bool
    {
        if ($this->changeFields !== null) {
            return self::test($this->changeFields, $field);
        }
        foreach ([$field, ...explode('.', $field)] as $name) {
            if ($this->matchesKey($name)) {
                return true;
            }
        }

        return false;
    }

    /**
     * @param  list<PathRule>  $rules
     * @return list<PathRule>
     */
    private static function below(array $rules, string $key): array
    {
        $found = [];
        foreach ($rules as $rule) {
            foreach (["=$key", '*'] as $segment) {
                if (isset($rule->children[$segment])) {
                    $found[] = $rule->children[$segment];
                }
            }
        }

        return $found;
    }

    /**
     * A name is prefixed with `=`, so that a key called `*` differs from the wildcard and no key becomes an integer.
     *
     * @return list<string>
     */
    private static function segments(string $path): array
    {
        preg_match_all('/(?:\\\\.|[^.\\\\])+/s', $path, $parts);
        $parts = $parts[0];
        if ($parts === [] || implode('.', $parts) !== $path || preg_grep('/^(?:\*|(?:[^.*\\\\]|\\\\[.*\\\\])+)$/D', $parts, PREG_GREP_INVERT) !== []) {
            throw new LogbirdException('redaction_options_invalid', 'A redaction path is not valid.');
        }

        return array_map(fn (string $part): string => $part === '*' ? '*' : '='.preg_replace('/\\\\([.*\\\\])/', '$1', $part), $parts);
    }

    private function scan(string $value): string
    {
        if (Text::exceeds($value, self::MAX_VALUE_LENGTH)) {
            return $value;
        }
        foreach ($this->detectors as $detector) {
            $value = match ($detector) {
                'privateKey' => $this->privateKeys($value),
                'urlCredentials' => self::replace(self::URL_CREDENTIALS, fn (array $m): string => $m[1].$this->replacement.'@', $value),
                'authorization' => $this->authorization($value),
                'jwt' => self::replace(self::JWT, fn (): string => $this->replacement, $value),
                'apiKey' => self::replace(self::API_KEY, fn (): string => $this->replacement, $value),
                'paymentCard' => self::cards($value),
                'email' => self::replace(self::EMAIL, fn (array $m): string => $m[0][0].'***@***.'.$m[1], $value),
                'phone' => self::phones($value),
                'iban' => self::replace(self::IBAN, fn (array $m): string => self::iban($m[0]), $value),
                'ipv4' => self::replace(self::IPV4, fn (array $m): string => '***.***.***.'.$m[1], $value),
                default => $value,
            };
            self::checkGrowth($value);
        }
        foreach ($this->patterns as $pattern => $replacement) {
            $value = self::replace($pattern, fn (array $m): string => $m[0] === '' ? '' : $replacement ?? $this->replacement, $value);
            self::checkGrowth($value);
        }

        return $value;
    }

    private static function checkGrowth(string $value): void
    {
        if (Text::exceeds($value, self::MAX_VALUE_LENGTH * 4)) {
            throw new LogbirdException('event_too_large', 'Redaction made a value too large.');
        }
    }

    /** A pattern that fails, for example at a backtracking limit, must stop the event rather than pass it unredacted. */
    private static function test(string $pattern, string $value): bool
    {
        return match (preg_match($pattern, $value)) {
            1 => true,
            0 => false,
            default => throw new LogbirdException('redaction_failed', 'A redaction pattern failed.'),
        };
    }

    /** @param  callable(array<string>): string  $callback */
    private static function replace(string $pattern, callable $callback, string $value): string
    {
        return preg_replace_callback($pattern, $callback, $value)
            ?? throw new LogbirdException('redaction_failed', 'A redaction pattern failed.');
    }

    /** @return list<array<array{string, int}>> */
    private static function find(string $pattern, string $value): array
    {
        if (preg_match_all($pattern, $value, $matches, PREG_SET_ORDER | PREG_OFFSET_CAPTURE) === false) {
            throw new LogbirdException('redaction_failed', 'A redaction pattern failed.');
        }

        return $matches;
    }

    private function privateKeys(string $value): string
    {
        if (! str_contains($value, '-----BEGIN ')) {
            return $value;
        }
        [$result, $end, $start, $label] = ['', 0, 0, null];
        foreach (self::find('~-----(BEGIN|END) ((?:[A-Z0-9]+ ){0,4}PRIVATE KEY)-----~', $value) as [[$marker, $offset], [$kind], [$name]]) {
            if ($kind === 'BEGIN') {
                [$start, $label] = [$offset, $name];
            } elseif ($name === $label) {
                $result .= substr($value, $end, $start - $end).$this->replacement;
                [$end, $label] = [$offset + strlen($marker), null];
            }
        }

        return $result.substr($value, $end);
    }

    private function authorization(string $value): string
    {
        [$result, $copied] = ['', 0];
        foreach (self::find(self::AUTHORIZATION, $value) as [[$scheme, $offset], [$header], [$kind]]) {
            $start = $offset + strlen($scheme);
            if ($offset < $copied || preg_match('~\G([A-Za-z0-9._\~+/-]+)=*~', $value, $token, 0, $start) !== 1) {
                continue;
            }
            $secret = $header !== '' || (strtolower($kind) === 'basic'
                ? strlen($token[0]) % 4 === 0 && str_contains((string) base64_decode($token[0], true), ':')
                : strlen($token[1]) >= 20 && strpbrk($token[1], '0123456789._~+/-') !== false);
            if ($secret) {
                $result .= substr($value, $copied, $start - $copied).$this->replacement;
                $copied = $start + strlen($token[0]);
            }
        }

        return $result.substr($value, $copied);
    }

    private static function cards(string $value): string
    {
        [$result, $copied] = ['', 0];
        foreach (self::find('~[0-9]+~', $value) as [[$run, $start]]) {
            if ($start < $copied || strlen($run) > 19 || $run[0] < '2' || $run[0] > '6' || preg_match('~[\p{L}\p{N}+_/#-]\z~u', self::characterBefore($value, $start)) === 1) {
                continue;
            }
            [$digits, $cardEnd, $lastFour] = ['', $start, ''];
            // A space can end a card number or join its next group. A hyphen only joins groups.
            for ($index = $start; strlen($digits) < 19; $index = $end) {
                $digits .= $value[$index];
                $end = $index + 1;
                if (ctype_digit($value[$end] ?? '')) {
                    continue;
                }
                $next = $value[$end] ?? '';
                $grouped = ($next === ' ' || $next === '-') && ctype_digit($value[$end + 1] ?? '');
                if (strlen($digits) >= 13 && ! ($grouped && $next === '-') && preg_match('~^[\p{L}\p{N}_]~u', self::characterAt($value, $end)) !== 1
                    && self::issuerLength($digits) && self::luhn($digits)) {
                    [$cardEnd, $lastFour] = [$end, substr($digits, -4)];
                    if (strlen($digits) === $end - $start) {
                        break;
                    }
                }
                if (! $grouped) {
                    break;
                }
                $end++;
            }
            if ($cardEnd !== $start) {
                $result .= substr($value, $copied, $start - $copied).'****'.$lastFour;
                $copied = $cardEnd;
            }
        }

        return $result.substr($value, $copied);
    }

    private static function characterBefore(string $value, int $offset): string
    {
        $from = $offset - 1;
        while ($from > 0 && (ord($value[$from]) & 0xC0) === 0x80) {
            $from--;
        }

        return $offset === 0 ? '' : substr($value, $from, $offset - $from);
    }

    private static function characterAt(string $value, int $offset): string
    {
        return preg_match('~\G(?:[\x00-\x7F]|[\xC0-\xFF][\x80-\xBF]*)~', $value, $match, 0, $offset) === 1 ? $match[0] : '';
    }

    private static function issuerLength(string $digits): bool
    {
        $length = strlen($digits);
        [$two, $three, $four] = [(int) substr($digits, 0, 2), (int) substr($digits, 0, 3), (int) substr($digits, 0, 4)];

        return match (true) {
            $digits[0] === '4' => $length === 16 || $length === 19,
            ($two >= 51 && $two <= 55) || ($four >= 2221 && $four <= 2720) => $length === 16,
            $two === 34 || $two === 37 => $length === 15,
            $two === 36 => $length >= 14,
            ($three >= 300 && $three <= 305) || $two === 38 || $two === 39 => $length === 14 || $length >= 16,
            $four === 6011 || ($three >= 644 && $three <= 649) || $two === 65,
            ($four >= 3528 && $four <= 3589) || $two === 62 => $length >= 16,
            default => false,
        };
    }

    private static function luhn(string $digits): bool
    {
        $sum = 0;
        foreach (array_reverse(str_split($digits)) as $position => $digit) {
            $doubled = (int) $digit * ($position % 2 === 0 ? 1 : 2);
            $sum += $doubled > 9 ? $doubled - 9 : $doubled;
        }

        return $sum % 10 === 0;
    }

    private static function phones(string $value): string
    {
        [$result, $copied] = ['', 0];
        foreach (self::find(self::PHONE, $value) as [[$phone, $offset]]) {
            $digits = (string) preg_replace('/[^0-9]/', '', $phone);
            if (strlen($digits) <= 15 && preg_match('/^[A-Za-z0-9_]/', $value[$offset + strlen($phone)] ?? '') !== 1) {
                $result .= substr($value, $copied, $offset - $copied).'+****'.substr($digits, -4);
                $copied = $offset + strlen($phone);
            }
        }

        return $result.substr($value, $copied);
    }

    private static function iban(string $candidate): string
    {
        if (preg_match('/\b'.substr($candidate, 0, 2).'([0-9]{2})/i', self::IBAN_LENGTHS, $registered) !== 1) {
            return $candidate;
        }
        $length = (int) $registered[1];
        $grouped = $candidate[4] === ' ';
        $end = $grouped ? $length + intdiv($length - 1, 4) : $length;
        if (strlen($candidate) !== $end && ! ($grouped && ($candidate[$end] ?? '') === ' ')) {
            return $candidate;
        }
        $compact = str_replace(' ', '', substr($candidate, 0, $end));
        if (strlen($compact) !== $length) {
            return $candidate;
        }
        $remainder = 0;
        foreach (str_split(strtoupper(substr($compact, 4).substr($compact, 0, 4))) as $character) {
            $remainder = (ctype_digit($character) ? $remainder * 10 + (int) $character : $remainder * 100 + ord($character) - 55) % 97;
        }

        return $remainder === 1 ? '****'.substr($compact, -4).substr($candidate, $end) : $candidate;
    }
}
