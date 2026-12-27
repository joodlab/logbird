<?php

return [
    // Your Logbird origin, without /v1/events. Plain http needs localhost or allow_insecure_http.
    'endpoint' => env('LOGBIRD_ENDPOINT'),
    'allow_insecure_http' => env('LOGBIRD_ALLOW_INSECURE_HTTP', false),

    // Used by logbird:deliver only. The web servers do not need it.
    'ingest_key' => env('LOGBIRD_INGEST_KEY'),

    // Used by Logbird::history() only.
    'read_key' => env('LOGBIRD_READ_KEY'),

    'environment' => env('LOGBIRD_ENVIRONMENT', env('APP_ENV', 'production')),

    // The database connection that holds your business data. Null is the default connection.
    'connection' => env('LOGBIRD_DB_CONNECTION'),
    'table' => 'logbird_outbox',

    // Arguments of Logbird\Redactor, by name: keys, addKeys, changeFields, paths, keepPaths, replacement, values, patterns.
    'redaction' => [],

    // Events in one request (1 to 1000) and how long the request may take.
    'batch_size' => 100,
    'timeout_seconds' => 30,

    // How old the oldest undelivered event may get before logbird:status warns, and before it fails.
    'warn_after_seconds' => 300,
    'critical_after_seconds' => 1800,

    // Hidden from every history read: ip, user_agent, actor_email. Any mask also hides the original document.
    'history_mask' => ['ip', 'user_agent', 'actor_email'],
];
