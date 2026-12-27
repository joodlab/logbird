<?php

// Router for PHP's built-in server: a stand-in that logs each request and plays the answers a test queued, in order.
$folder = getenv('STAND_IN');
$body = file_get_contents('php://input');
$events = json_decode($body, true)['events'] ?? [];
file_put_contents("$folder/requests", json_encode([
    'method' => $_SERVER['REQUEST_METHOD'], 'uri' => $_SERVER['REQUEST_URI'], 'key' => $_SERVER['HTTP_AUTHORIZATION'] ?? null,
    'retry' => $_SERVER['HTTP_LOGBIRD_RETRY'] ?? null, 'body' => $body,
])."\n", FILE_APPEND | LOCK_EX);
$answers = json_decode(file_get_contents("$folder/answers"), true);
$answer = array_shift($answers);
file_put_contents("$folder/answers", json_encode($answers));
usleep(($answer['delayMs'] ?? 0) * 1000);
http_response_code($answer['status'] ?? 202);
foreach ($answer['headers'] ?? [] as $header) {
    header($header);
}
echo $answer['raw'] ?? json_encode($answer['body'] ?? ['accepted' => count($events), 'ids' => array_column($events, 'id'), 'rejected' => [], 'warnings' => []]);
