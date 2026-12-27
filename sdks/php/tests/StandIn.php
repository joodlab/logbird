<?php

declare(strict_types=1);

namespace Logbird\Tests;

use RuntimeException;

/** A real HTTP server on this machine that answers what a test tells it to. By default it accepts every event. */
final class StandIn
{
    public readonly string $url;

    private readonly string $folder;

    /** @var resource */
    private $process;

    public function __construct()
    {
        $this->folder = sys_get_temp_dir().'/logbird-stand-in-'.bin2hex(random_bytes(6));
        mkdir($this->folder);
        $this->answer();
        $socket = stream_socket_server('tcp://127.0.0.1:0') ?: throw new RuntimeException('No free port');
        $address = (string) stream_socket_get_name($socket, false);
        fclose($socket);
        $this->url = "http://$address";
        $process = proc_open([PHP_BINARY, '-S', $address, __DIR__.'/stand-in.php'], [2 => ['file', '/dev/null', 'w'], 1 => ['file', '/dev/null', 'w']], $pipes, null, ['STAND_IN' => $this->folder]);
        $this->process = $process ?: throw new RuntimeException('The stand-in did not start');
        for ($try = 0; $try < 200 && ! @fsockopen('127.0.0.1', (int) parse_url($this->url, PHP_URL_PORT)); $try++) {
            usleep(10_000);
        }
    }

    /** A test that fails must not leave its server running. */
    public function __destruct()
    {
        $this->stop();
    }

    /** @param  array<string, mixed>  ...$answers  Played in order, then every event is accepted again. */
    public function answer(array ...$answers): void
    {
        file_put_contents("$this->folder/answers", json_encode($answers));
    }

    /** @return list<array{method: string, uri: string, key: ?string, retry: ?string, body: string}> */
    public function requests(): array
    {
        $lines = is_file("$this->folder/requests") ? file("$this->folder/requests", FILE_IGNORE_NEW_LINES) : [];

        return array_map(fn (string $line): array => json_decode($line, true), $lines ?: []);
    }

    public function stop(): void
    {
        if (is_resource($this->process)) {
            proc_terminate($this->process, 9); // SIGKILL. Only the pcntl extension defines that constant.
            proc_close($this->process);
            array_map(unlink(...), glob("$this->folder/*") ?: []);
            rmdir($this->folder);
        }
    }
}
