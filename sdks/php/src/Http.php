<?php

declare(strict_types=1);

namespace Logbird;

use SensitiveParameter;

/** @internal One request to Logbird. It never follows a redirect, because that would hand the key to another host. */
final readonly class Http
{
    public const VERSION = '0.6.1';

    private const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

    private string $origin;

    public function __construct(
        string $endpoint,
        #[SensitiveParameter] private string $key,
        private int $timeoutMs = 30_000,
        bool $allowInsecureHttp = false,
    ) {
        $url = parse_url($endpoint);
        $host = $url['host'] ?? '';
        $secure = match ($url['scheme'] ?? '') {
            'https' => true,
            'http' => $allowInsecureHttp || in_array($host, ['localhost', '127.0.0.1', '[::1]'], true),
            default => false,
        };
        if ($host === '' || ! $secure || isset($url['user']) || isset($url['query'])) {
            throw new LogbirdException('endpoint_invalid', 'The Logbird endpoint must be an https URL. Plain http needs localhost or allow_insecure_http.');
        }
        if ($key === '' || $timeoutMs < 1) {
            throw new LogbirdException('options_invalid', 'A Logbird key and a positive timeout are required.');
        }
        $this->origin = rtrim($endpoint, '/');
    }

    /**
     * @param  list<string>  $headers
     *
     * @throws LogbirdException `request_failed` or `request_timeout` when there is no complete answer.
     */
    public function send(string $method, string $path, ?string $body = null, array $headers = [], #[SensitiveParameter] ?string $token = null): HttpAnswer
    {
        $received = '';
        $retryAfter = null;
        $handle = curl_init($this->origin.$path);
        curl_setopt_array($handle, [
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_HTTPHEADER => [
                'Authorization: Bearer '.($token ?? $this->key),
                'Content-Type: application/json',
                'X-Logbird-SDK: php/'.self::VERSION,
                'Expect:',
                ...$headers,
            ],
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_PROTOCOLS_STR => 'http,https',
            CURLOPT_NOSIGNAL => true,
            CURLOPT_TIMEOUT_MS => $this->timeoutMs,
            CURLOPT_HEADERFUNCTION => static function ($handle, string $line) use (&$retryAfter): int {
                if (preg_match('/^retry-after:\s*(\d{1,6})\s*$/i', $line, $match) === 1) {
                    $retryAfter = (int) $match[1];
                }

                return strlen($line);
            },
            // A short count makes curl stop, so a broken server cannot fill the memory.
            CURLOPT_WRITEFUNCTION => static function ($handle, string $chunk) use (&$received): int {
                $received .= $chunk;

                return strlen($received) > self::MAX_RESPONSE_BYTES ? 0 : strlen($chunk);
            },
        ] + ($body === null ? [] : [CURLOPT_POSTFIELDS => $body]));
        curl_exec($handle);
        $error = curl_errno($handle);
        $status = curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
        if ($error !== 0) {
            throw $error === CURLE_OPERATION_TIMEDOUT
                ? new LogbirdException('request_timeout', 'Logbird did not answer in time.', $status ?: null)
                : new LogbirdException('request_failed', "The request to Logbird failed (curl error $error).", $status ?: null);
        }

        return new HttpAnswer($status, $received, $retryAfter);
    }
}
