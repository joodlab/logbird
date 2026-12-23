<?php

declare(strict_types=1);

namespace Logbird\Tests;

use Logbird\LogbirdException;
use Logbird\Redactor;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/** Runs the fixture that the TypeScript and .NET SDKs share. */
final class RedactorTest extends TestCase
{
    private static function fixture(bool $assoc = true): mixed
    {
        return json_decode((string) file_get_contents(__DIR__.'/../../dotnet/tests/Logbird.Tests/Fixtures/redaction-parity.json'), $assoc, flags: JSON_THROW_ON_ERROR);
    }

    /** @return iterable<string, array{object}> */
    public static function cases(): iterable
    {
        foreach (self::fixture(false)->cases as $case) {
            yield $case->name => [$case];
        }
    }

    #[DataProvider('cases')]
    public function test_it_redacts_what_the_other_sdks_redact(object $case): void
    {
        $native = fn (?string $source): ?string => $source === null ? null : '~'.str_replace('~', '\~', $source).'~'.(($case->ignoreCase ?? false) ? 'i' : '');
        $values = $case->values ?? null;
        $patterns = [];
        foreach ($values->patterns ?? [] as $pattern) {
            $patterns[(string) $native($pattern->pattern)] = $pattern->replacement ?? null;
        }
        $builtins = $values === false ? false : ($values->builtins ?? []);
        $redactor = new Redactor(
            $native($case->keys) ?? Redactor::DEFAULT_SECRET_KEYS, $case->addKeys ?? [], $native($case->changeFields), $case->paths ?? [], $case->keepPaths ?? [],
            $case->replacement ?? '[redacted]', $builtins === false ? false : (array) $builtins, $patterns,
        );
        $input = $case->input;
        if (isset($case->syntheticKeyParts)) {
            $input->metadata = (object) ['note' => implode(' ', array_map(fn (array $part): string => '('.$part[0].str_repeat($part[2], $part[1]).')', $case->syntheticKeyParts))];
        }
        // PCRE and .NET both let `$` match before a final line feed.
        self::assertEquals($case->expectedDotnet ?? $case->expected, json_decode($redactor->redact(get_object_vars($input))));
    }

    public function test_it_keeps_ordinary_audit_values(): void
    {
        $event = ['id' => 'fixture', 'action' => 'booking.updated', 'metadata' => self::fixture()['ordinaryAuditValues']];
        $plain = (new Redactor(values: false))->redact($event);
        self::assertSame($plain, (new Redactor)->redact($event));
        $personal = ['email' => true, 'phone' => true, 'iban' => true, 'ipv4' => true];
        self::assertSame($plain, (new Redactor(keepPaths: ['metadata.phoneId.*', 'metadata.version.*'], values: $personal))->redact($event));
    }

    public function test_an_object_cannot_hide_in_an_id(): void
    {
        foreach (self::fixture()['invalidIdentifiers'] as $case) {
            try {
                (new Redactor)->redact($case['input']);
                self::fail($case['name']);
            } catch (LogbirdException $error) {
                self::assertSame('redaction_identifier_invalid', $error->reason);
            }
        }
    }

    public function test_a_pattern_that_fails_stops_the_event(): void
    {
        $limit = ini_set('pcre.backtrack_limit', '100');
        $jit = ini_set('pcre.jit', '0');
        try {
            (new Redactor(patterns: ['/(?:a+)+$/' => 'x']))->redact(['action' => 'a', 'description' => str_repeat('a', 60).'!']);
            self::fail('The event passed');
        } catch (LogbirdException $error) {
            self::assertSame('redaction_failed', $error->reason);
        } finally {
            ini_set('pcre.backtrack_limit', (string) $limit);
            ini_set('pcre.jit', (string) $jit);
        }
    }

    public function test_it_refuses_options_that_would_do_nothing(): void
    {
        foreach ([['keys' => '/('], ['values' => ['emails' => true]], ['paths' => ['metadata..note']]] as $options) {
            try {
                new Redactor(...$options);
                self::fail((string) json_encode($options));
            } catch (LogbirdException $error) {
                self::assertSame('redaction_options_invalid', $error->reason);
            }
        }
    }
}
