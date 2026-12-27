<?php

declare(strict_types=1);

namespace Logbird\Tests;

use Logbird\Http;
use PHPUnit\Framework\TestCase;

/** Keeps what the package says about itself in step with the repository. */
final class PackageTest extends TestCase
{
    private const REPOSITORY = __DIR__.'/../../..';

    private static function read(string $file): string
    {
        return (string) file_get_contents(self::REPOSITORY."/$file");
    }

    /** @return array<string, mixed> */
    private static function manifest(string $file): array
    {
        return json_decode(self::read($file), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_the_sdk_reports_the_release_version(): void
    {
        self::assertSame(self::manifest('package.json')['version'], Http::VERSION, 'Set Logbird\Http::VERSION to the version in the root package.json.');
    }

    public function test_every_file_names_the_same_php_minimum(): void
    {
        $constraint = self::manifest('sdks/php/composer.json')['require']['php'];
        self::assertSame(1, preg_match('/^\^(\d+)\.(\d+)$/D', $constraint, $minimum), $constraint);
        $version = "$minimum[1].$minimum[2]";
        self::assertSame($constraint, self::manifest('examples/laravel/composer.json')['require']['php']);
        self::assertStringContainsString("Needs PHP $version ", self::read('sdks/php/README.md'));
        self::assertStringContainsString("need PHP $version ", self::read('examples/laravel/README.md'));
        self::assertStringContainsString('min: '.((int) $minimum[1] * 10000 + (int) $minimum[2] * 100), self::read('sdks/php/phpstan.neon'));
        self::assertStringContainsString("php: ['$version', ", self::read('.github/workflows/php.yml'));
    }
}
