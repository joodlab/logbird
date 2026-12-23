# @logbird/sdk

Dependency-free capture for Node 20+ and modern browsers with Fetch and Web Crypto.
The structural `EventInput` type is copied from contracts so publishing does not
require a private workspace package. Keep envelope additions synchronized with contracts.

## Install

```sh
npm install --save-exact @logbird/sdk@0.6.0
# or
pnpm add --save-exact @logbird/sdk@0.6.0
```

See the [0.6.0 API](https://github.com/joodlab/logbird/blob/v0.6.0/packages/sdk/README.md#capture) for this release.
This guide also covers features that 0.6.0 does not have: `@logbird/sdk/delivery`, `changeTerm`, `record` and `commit`
on a change, `ingest_warning` and `LogbirdError.serverCode`.
To try them, [build and install local tarballs](https://github.com/joodlab/logbird/blob/master/docs/integrating-a-backend.md#install-from-tarballs).

The SDK ships ES modules only. TypeScript 6 and 7 check the declarations under `nodenext`
and `bundler` resolution.

### Install from a GitHub Release

To vendor the SDK, replace `X.Y.Z` with a [release version](https://github.com/joodlab/logbird/releases).
The command stops if the download or checksum check fails. On macOS, use `shasum -a 256 --check`
in place of `sha256sum --check`. For npm, replace `pnpm add` with `npm install`.

```sh
version=X.Y.Z
base="https://github.com/joodlab/logbird/releases/download/v$version"
mkdir -p vendor/logbird && cd vendor/logbird &&
  curl -fsSLO "$base/SHA256SUMS" && curl -fsSLO "$base/logbird-sdk-$version.tgz" &&
  grep " logbird-sdk-$version.tgz\$" SHA256SUMS | sha256sum --check &&
  cd ../.. && pnpm add "./vendor/logbird/logbird-sdk-$version.tgz"
```

Commit `vendor/logbird/` and the lockfile; the lockfile pins the tarball's SHA-512 integrity.
You can also depend on the Release URL directly:
`pnpm add https://github.com/joodlab/logbird/releases/download/vX.Y.Z/logbird-sdk-X.Y.Z.tgz`,
or the same with `npm install` (npm 12 first needs `allow-remote=root` in the project's
`.npmrc`). For adapters, [use local files and overrides](https://github.com/joodlab/logbird/blob/master/docs/integrating-a-backend.md#install-from-tarballs)
so all Logbird packages share the same SDK tarball.

### pnpm 11 workspaces

Run the download and verification from the package that uses the SDK. Commit its
`vendor/logbird/` directory and the workspace lockfile. Use
`file:vendor/logbird/logbird-sdk-X.Y.Z.tgz` in that package's `package.json`.
If Docker installs from pruned manifests, copy the app's `vendor/` into the same path under
the pruned workspace before installing. With pnpm 11.8.0, a clean frozen install failed with
`ENOENT` when the tarball was missing from the path in the lockfile.
[Dockerfile example](https://github.com/joodlab/logbird/blob/master/docs/integrating-a-backend.md#pnpm-11-workspaces).

In pnpm 11.8.0, workspace resolution has omitted `integrity` from the SDK's lockfile entry
when reusing the Release URL tarball from the store. When adding the SDK or bumping its version,
start with the lockfile from before the SDK change, keep the new URL in `package.json`, and run
`pnpm install --lockfile-only --store-dir <empty temporary directory>` from the workspace root.
Check for `integrity` in the SDK's lockfile entry, run `pnpm install --frozen-lockfile` with your
normal store, then delete the temporary store.

With the missing hash, pnpm 11.8.0 reported this error on frozen install.

```text
[ERR_PNPM_MISSING_TARBALL_INTEGRITY] Cannot install package "@logbird/sdk@<Release URL>": its lockfile entry has no "integrity" field, so pnpm cannot verify the downloaded tarball.
```

## Capture

```ts
import { Logbird } from '@logbird/sdk';
const audit = new Logbird({
  // Your Logbird public origin, e.g. https://audit.example.com (http://localhost:4600 for a local stack).
  endpoint: (process.env.LOGBIRD_ENDPOINT)!, apiKey: (process.env.LOGBIRD_INGEST_KEY)!,
  onError: () => console.warn('Audit delivery failed'),
});
audit.track({ action: 'hotel.updated', actor: { type: 'user', id: 'user_42' } });
await audit.flush();
// On process exit, explicitly drain before exiting:
await audit.shutdown();
```

`track(event): void` never throws, even when `onError` throws. It snapshots the
event, assigns UUIDv7 and a timestamp when absent, and batches by rows, bytes and
time. `flush(): Promise<void>` covers events queued or already sending at the
call, including a call made during shutdown. It settles independently of later
captures and rejects with unresolved events retained for retry. Await the adapter's `audit.pending()` first to include
pending preparation in a direct flush. `shutdown(): Promise<void>` closes capture
and drains under one `shutdownTimeoutMs` budget (default 10,000 ms, 0 to stop
immediately). The budget includes pending integration context resolution, an active
batch, retries and the queued tail.
If delivery fails or takes too long, shutdown reports each remaining event as a
`shutdown` drop and rejects. Always await shutdown in the host's lifecycle.

Pass plain JSON data with own enumerable fields to `track()`. Even with `preserveId`, inherited and
non-enumerable ids are omitted and receive a fresh id. The 256 KiB limit applies both before and after
repairing an id replaced by a top-level `toJSON`. Call `flush()`
and `shutdown()` from the host lifecycle outside `beforeSend`, `onDrop` and
`onError`. An event still inside `beforeSend` when shutdown starts can be
refused and counted as a `shutdown` drop.

The defaults are 100 rows, a 1000 ms batching interval and 5 retries. Requests
stay below 5 MB and 1000 rows, with a 256 KiB per-event limit. Each request has
up to 30 seconds and each batch send has up to five minutes. On Node, batching
and background request and backoff timers are unreferenced. An explicit flush
or shutdown keeps the active delivery timers referenced while it waits.

Ingest and read requests use manual redirect handling. Configure the endpoint
as the serving origin. A redirect stops delivery of the batch and reports `ingest_redirect` with
the HTTP status when available. A browser's opaque redirect hides the status. A network failure
without a redirect remains retryable. Ingest
acknowledgements are limited to 4 MiB and read pages to 64 MiB. The SDK cancels
unused or oversized bodies. An unreadable or oversized acknowledgement leaves
the covered events eligible for retry. Reads validate the returned event shape
and have a 30-second deadline. Before each dispatch, a fetch transport with
four pending cancellations or abandoned reads refuses the new read until cleanup
completes. Callers control read concurrency. Simultaneous aborts of reads already
dispatched can put more than four operations into cleanup.

Do not ship private ingest keys in a public browser bundle.

`endpoint` is the public origin that serves the console, the same value as the server's `APP_URL`.
It forwards `/v1` to the API, which stays on a private listener (never expose `:4601`). The API
reference is at `<origin>/docs` and the OpenAPI document at `<origin>/openapi.json`.

429, 5xx and network failures retry the same serialized batch with exponential
backoff and jitter (numeric Retry-After supported). Missing acknowledgements
are retried too. After retry exhaustion, flush rejects and retains unresolved
events. Background flush reports through `onError`. An explicit later flush
retries the retained batch. The queue is memory-only;
crashes before server acknowledgement can lose pending events. The server arbitrates immutable ids; exact retries do not repeat ClickHouse rollups.

Carry the initiating actor and operation ID through job data:

```ts
const operationId = crypto.randomUUID();
const requestEventId = crypto.randomUUID();
const actor = { type: 'user', id: 'user_42', name: 'Demo operator' };
audit.track({ id: requestEventId, action: 'crm.sync.requested', actor,
  executor: { type: 'api', id: 'api-server' }, context: { operationId } });
// Pass { actor, operationId, parentEventId: requestEventId } into the job.
audit.track({ action: 'guest.updated', actor,
  executor: { type: 'worker', id: 'guest-sync-worker', jobId: 'job_1', attempt: 2 },
  context: { operationId, parentEventId: requestEventId },
  changes: [{ field: 'status', before: 'pending', after: 'ready' }] });
// Scheduled work uses actor: { type: 'system', id: 'crm-scheduler' }.
```

Send change values as their JSON types. Use `10` for a number and `null` for an explicit
null. Omit `before` when creating a field or `after` when removing it. Reads include
`beforeKind` and `afterKind` when the server recorded them.

Do not log raw SDK error objects, events, headers or credentials. Use safe diagnostic messages as above.

## What search can find

Logbird stores each event exactly as sent, up to the 256 KB event limit (event detail returns
it unless a field mask hides it, and the `jsonl-evidence` export carries it), and indexes it
for search with caps. The known fields are columns
cut to a length in UTF-16 code units (`action` 200, ids 256, names 512, `description` 4,096), with the
first 64 `targets` and 256 `changes`. Every other field (`metadata.*`, other top-level
fields, extra keys on the actor, executor, tenant, context or a target) becomes an attribute
searched by its dotted path, such as `metadata.plan:pro`: flattened to six path segments
(arrays and deeper objects as JSON text), at most 256 from your fields per event, each text value's first 2 KB.
A field past a cap is not searchable but stays in the stored event. So an event whose
`metadata` holds `importer` and a 300-key `settings` object indexes `metadata.importer` and
the first 255 settings keys; the other 45 are only in event detail and the `jsonl-evidence` export. The
[backend guide](https://github.com/joodlab/logbird/blob/master/docs/integrating-a-backend.md#what-search-can-find)
lists every cap.

## Outage backpressure

The SDK retains at most `maxQueueSize` queued or preparing events (default 10,000), plus one in-flight
batch (at most `batchSize`, default 100). Each event is capped at 256 KiB; this is an event
count limit, not a byte budget. Size the queue for your payloads and memory budget.
`dropPolicy: 'oldest'` (default) keeps recent events; `'newest'` preserves queued history.
`client.dropped` counts every drop, and `client.droppedByReason` gives the counts
by reason. `onDrop(event, details)` receives `details.reason`, `mayBeStored`, and
the approved rejection code or HTTP status when available. Queued drops carry
the full serialized event snapshot. Local refusals before enqueue carry only
bounded id and action fields. Keep these snapshots out of operational logs.
If `mayBeStored` is true and you replay from an outbox, reuse the original id and
content, including the original timestamp.
`client.possiblyStoredDropsByReason` counts uncertain drops even when a notification
could not be delivered. Pending resolver captures reserve queue capacity. A
reservation that is already preparing cannot be displaced by a newer capture.

`client.queueSize` reports queued events. Failed batches re-enter the same bounded
queue with the same drop policy. Diagnostic callbacks run after queue mutations.
The SDK observes rejected callback promises and counts failures in
`client.failedNotifications`. It skips new notifications when 1024 are outstanding
or 1024 have already been posted in the same event loop turn and counts those
in `client.skippedNotifications`. Capture attempted synchronously inside a client
diagnostic callback is counted as `diagnostic_reentry`. Flush and shutdown allow scheduled
callbacks to start before settling. Callers own any asynchronous work in their callbacks.

```ts
const client = new Logbird({ endpoint, apiKey, maxQueueSize: 1000,
  dropPolicy: 'oldest', onDrop: () => metrics.increment('audit.dropped') });
```

A trail always names its time window. `range: { from }` reads from `from` (inclusive) to `to` (exclusive; now when
absent), on the event's timestamp. Without `from` the server reads only the 24 hours before `to`, and a short history
would look complete, so `trailQuery` throws a `TrailQueryError` for a trail without `range` or without `range.from`.
To read that default window on purpose, pass `range: SERVER_DEFAULT_RANGE`. Every page states the window the server
applied as `page.range` (absent from servers older than 0.4.1). `order: 'asc'` reads oldest first (default
`desc`); events in the same millisecond are ordered by id, not by cause, so read causation from
`context.parentEventId`.

```ts
import { changeTerm, iterateAuditTrail, readAuditEvent, readAuditTrail, trailQuery } from '@logbird/sdk/read';

// A tenant-scoped read key: detail and its parents stay inside the tenant too (a project-wide key's detail can
// include another tenant's parent).
const options = { endpoint, readKey: tenantScopedReadKey };
const trail = { target: { type: 'booking', id: 'bk_1042' }, tenant: 'biz_7', range: { from: '2026-01-01T00:00:00Z' } };
const page = await readAuditTrail(options, trailQuery({ ...trail, order: 'asc' })); // one page; page.range is the window
for await (const event of iterateAuditTrail(options, { ...trail, order: 'asc' })) render(event); // every page
const first = page.data[0];
const detail = first ? await readAuditEvent(options, first.id) : null; // parents, childCount, payload; null when unknown
```

### Reading a whole trail

The [reading guide](https://github.com/joodlab/logbird/blob/master/docs/reading-history.md) shows how to rebuild a
record's complete history step by step, with these helpers and with plain HTTP.

Use `https` for any endpoint that leaves a trusted network: the read key is sent as a bearer header.

The console's record page shows a record's history; `iterateAuditTrail` with that record as `target: { type, id }` (a
`record:` selector) and an explicit `range` is its programmatic equivalent, and the `range` each page reports is the
window the server applied.

`iterateAuditTrail(options, trail)` needs `range: { from }` with `Z` or an offset (or `Date`s); `to` is optional. It reads
the trail and options once, when called, and every page through the same bounded read as `readAuditTrail`. **A pass
that completes** has yielded, once each, every event the server returned for the window the first page reported, which
must be the window asked for (the server may only move a bound onto its store limits, 1900 to 2299): every later page
is sent with that window and must report it, every yielded event lies in it, and the pass ends only when a page reports
no next cursor. A page that fails any of these checks fails the pass with a `LogbirdError` (`read_window_unverified`
or `read_invalid_response`) before any of its events is yielded, so a pass never yields a row twice or from outside the
window, and never stops early without an error. Against a server that does not report its window, a trail without
`to` fails before yielding anything. **It does not guarantee** a snapshot: each page is read when it is requested, so an
event stored during the pass with a timestamp behind your position (or before `from`) is not returned, and a relative
time in `q` (`receivedAt:>now-1h`) moves with each request. To pick up late arrivals, read again later over a window
that covers when they can have occurred, with `receivedAt:>=` in `q` starting well before the last `receivedAt` you saw
(receipt times are not a strict sequence), and skip ids you already have. Breaking out of the loop stops the pass before
its next request. To drop repeats, a pass keeps every id it has yielded (roughly 100 bytes per event), so its memory grows with the
trail: split a very large window into several passes.

`readAuditEvent(options, id)` returns one event with its nearest ancestors (`parents`, furthest first), how many events
name it as their parent (`childCount`; list them with `parent:` and the id quoted by the query language rules, over a
window that covers them), how many share its operation, and its original `payload` (null under a field mask), or
`null` for a 404. It uses the same bounded read and `LogbirdError` codes; where a runtime has no `JSON.rawJSON`, a
payload holding a number a double cannot keep fails with `read_inexact_number` instead of being rounded.

`readHistoryHorizon(options)` returns how far back the key's history reaches: `oldestEventAt`, the timestamp of the
oldest event the key or viewer token can find through search (within its scope), or null when it finds none, and the
project's configured `retentionDays` policy. For a whole-history pass, read from `oldestEventAt` to the end of the
searchable range, `2299-12-31T23:59:59.999Z` (`to` is exclusive): an event can be dated up to one day after the server received it,
so a `to` from your own clock can miss events. `oldestEventAt` describes what is stored now: an empty history before it
does not prove that nothing happened, since retention runs delete older events for good. It can also move back: an
event dated before it can arrive later, and a pass from the earlier value misses it, so read the horizon again before
each whole-history pass. It uses the same bounded read and `LogbirdError` codes; a server without the route answers
`read_http_error` with status 404.

```ts
import { iterateAuditTrail, readHistoryHorizon } from '@logbird/sdk/read';

const horizon = await readHistoryHorizon(options); // { retentionDays, oldestEventAt }
if (horizon.oldestEventAt) {
  const range = { from: horizon.oldestEventAt, to: '2299-12-31T23:59:59.999Z' }; // the end of the searchable range
  for await (const event of iterateAuditTrail(options, { ...trail, range, order: 'asc' })) render(event);
}
```

`changeTerm` writes the search term for a field that took a value, both on the same change. It is not in
SDK 0.6.0. The server must support change pairs, which arrived with ClickHouse migration `014_change_attribution.sql`; an
older one reads the term as an attribute lookup:

```ts
trailQuery({ target: { type: 'article', id }, range, q: changeTerm('after', 'status', 'PUBLISHED') });
```

`trailQuery` throws a `TypeError` rather than return a project-wide query: a trail needs a target, actor, tenant or
query, and a selector key passed without a value (say `tenant: undefined`) is an error, not an absent filter. A `q` must
parse as one complete Logbird query on its own; it is ANDed with the selectors.
`trailQuery` and `readAuditTrail` first copy their input into a frozen snapshot of strings and numbers, reading each
property once (getters, inherited and non-enumerable properties included), and throw a `TrailQueryError` (a `TypeError`;
test with `isTrailQueryError`) for a value of the wrong type. Selectors, `q` and `cursor` are strings; a range bound is
a `Date`, whole epoch milliseconds or an ISO 8601 string (checked by the server); a trail's `range` needs `from`;
`limit` is a number (`limit: 20`; at runtime a string of decimal digits is also accepted, because the Nuxt route
forwards URL query values); the options, `target`, `range` and query are plain objects or class
instances whose fields are named properties. Containers that keep entries elsewhere are refused: anything with an
iterator, or with a method named `get`, `getTime`, `getReader` or `then` (arrays, `Map`s, `URLSearchParams`, `Headers`,
`FormData`, Map-like stores, streams, promises, `Date`s). Whatever the input, `readAuditTrail` never sends a request
without a non-blank `q`: build it with `trailQuery`, or pass `q: 'timestamp:*'` to read a whole project on purpose. `readAuditTrail` sends only the known search
fields (`q`, `lang`, `from`, `to`, `limit`, `cursor`, `order`).
The read helpers require Logbird 0.2.0 or later: against an older server a selector value containing `*` is read as a
prefix, so it can match more than the named tenant, actor or record.
Read adapters expose failures: Vue `useAuditTrail` sets `error` and clears `loading`;
render that error before treating an empty `data` array as success. Its `refresh()` resolves
with the error in reactive state, including SSR; never throw it from `serverPrefetch`.
The examples return 502 on read failure. Set `LOGBIRD_ENDPOINT` for both capture and read.

Ingest accepts a single event object, `{ "events": [...] }`, or a bare JSON array (1-1000 events).
`occurredAt` defaults to receive time when omitted. Supplied values should be ISO-8601 or epoch milliseconds within
receive time minus 3650 days through plus 24 hours. Only `action` is required, so an unusable `occurredAt` (unparsable,
epoch **seconds** — numbers below 1e11 —, or outside that window) never drops the event: it is stored at receive time,
the original value is kept in `attributes['logbird.occurredAt.rejected']` and the payload, and the response lists it
in `warnings[]` with the reason. Events without an `action` are per-event `rejected[]` entries; valid siblings are
durably inserted. SDK partial rejections invoke `onDrop` once per rejected position with its code when recognized
and `onError` with the rejection count. Permanent
HTTP errors (except 429) drop the batch and report; transient failures retain it for retry.

## Host context options (0.2)

```ts
import { Logbird } from '@logbird/sdk';
const client = new Logbird({
  endpoint: process.env.LOGBIRD_ENDPOINT,
  apiKey: process.env.LOGBIRD_INGEST_KEY,
  enabled: Boolean(process.env.LOGBIRD_INGEST_KEY),
  defaults: { environment: 'staging' },
  onError: () => console.warn('Audit delivery failed'),
});
client.track({ action: 'record.updated', metadata: { token: 'never stored' } });
await client.shutdown();
```

An unset key requires `enabled: false`. Disabled clients require neither endpoint nor key;
track does nothing and flush/shutdown resolve immediately. Enabled clients require both.
Defaults are shallow merged under events; context and metadata merge one level deep.
Explicit undefined values override defaults. beforeSend runs after defaults and id/time
stamping. Redaction runs next, followed by the 256 KiB check on the resulting JSON.
Returning null/undefined records a `filtered` drop. A throwing hook records a
`before_send_failed` drop and reports through `onError`.

Before copying input or invoking `beforeSend`, the SDK checks a 1 MiB lower
bound of its JSON size and a depth of 1,000 levels within metadata and each
change value. The lower bound counts one
byte per UTF-16 code unit of keys and values, plus JSON framing and literals.
The guard is an approximation. A few hundred bytes of SDK-added framing can
affect results near the limit, and TypeScript and .NET also estimate numeric
values differently.
An event outside those limits is reported as `input_too_large` or
`input_too_deep`, even if redaction would have reduced the output. Supply
ordinary JSON data and convert accessor-backed values to plain data at capture.
The final 256 KiB cap measures the actual serialized UTF-8 bytes. A redaction
result that exceeds this output limit is reported as `too_large`.

`onWarning` receives a warning with a stable `code` and the `field` it is about:
`party_id_normalization` when party identifiers or target types may be indexed
differently because of whitespace, length or lone surrogates, or when there are
more than 64 targets; `changes_truncated` (with `count` and `limit`) when the
event's changes come from a `changesBetween` that found more than it kept; and
`action_unknown`, `action_targets_missing` (with `missing`),
`action_targets_unexpected` (with `unexpected`) or `action_changes_missing` from a
validating `typedAudit`; and `geo_invalid` when a `context.geo` field the server
would refuse was left out of a captured event. For each server warning, `onWarning`
receives `ingest_warning` with the stored `eventId`, the zero-based `index` within
the request that settled it, the server's `ingestCode` (`targets_truncated`,
`changes_truncated`, `change_fields_truncated`, `outside_retention`, `reserved_source`, or a later code), the counts the
server sent (`sent`, `indexed`, `limit`, `cut`) and its `reason`; `field` is
`targets`, `changes` or `event`. It is reported once, by the delivery attempt
that settles the event. Otherwise the SDK sends the values
as supplied. The server decides whether to accept the event. No warning handler is
installed by default: pass `onWarning` to see them.

`LogbirdError` supports a stable `code` and safe numeric `status` and `count`
fields when applicable. Use these fields for operational logs. When retries end
on a `503` whose body names `ingest_pending` or `ingest_unavailable`, the error
also carries that `serverCode`, and `count` is the number of events still queued
for the next flush; the server's message text is never copied. The SDK reports
approved rejection codes through `onDrop` and leaves its event snapshot
available for recovery. A read cancelled before dispatch rejects with the
caller's abort reason. Cancellation after dispatch uses a standard `AbortError`
with a fixed message.

## Redaction

Every event passes through client redaction, including events from framework
adapters, `createAudit`, and BullMQ's `jobAudit`. The SDK applies the rules to the
value returned by `beforeSend` and checks the size of the redacted JSON. It
reports preparation, redaction and size failures through `onError` and counts
them by reason. A redaction failure is `redaction_failed`. These refusals supply
only bounded action and event ID fields to `onDrop` with `mayBeStored: false`.

Redaction is on by default. `DEFAULT_SECRET_KEYS` matches passwords, secrets,
tokens, OTPs, API keys, authorization, cookies, credentials and private keys.
The SDK also masks recognizable secret substrings inside string values.
Pass `redaction: false` to disable client redaction. Use these options to set
your policy.

| Option | Behavior |
| --- | --- |
| `keys` | A regular expression that replaces the default pattern. It matches any part of a key at any depth unless you anchor it, as in `/^token$/`. The default also matches keys such as `tokenCount` and `secretary`. |
| `addKeys` | Extra literal substrings checked separately from `keys`. ASCII letter case is ignored. Non-ASCII characters match exactly, and characters such as `.` are literal. |
| `changeFields` | A regular expression for the whole `field` name of a change. A match replaces its present `before` and `after` values. Omit it to apply `keys` and `addKeys` to the whole name and each dot-separated segment, so `/^pin$/i` matches `account.pin`. |
| `replacement` | A string that replaces each matched value. The console recognises the default `[redacted]` in change values and displays “value redacted”. Custom replacement strings appear as recorded. |
| `paths` | Exact locations to redact regardless of their key. |
| `keepPaths` | Exact locations exempt from their own key match and all value scans. Descendants still get checked. |
| `values` | Set to `false` to skip value scanning. Use `builtins` to toggle detectors and `patterns` to add your own. |

After protecting the identifier fields, the SDK applies these rules in order.

1. An explicit `paths` match forces redaction.
2. A matching change field forces redaction of its present `before` and `after` values.
3. A match on a party or the top-level `context` redacts its non-identifier fields. For example,
   `keys: /actor/` redacts the staff email even with `keepPaths: ['actor.email']`.
4. A `keepPaths` match exempts the node from its own key match and its value scan. For example,
   keeping `actor` prevents `/actor/` from triggering whole-party redaction.
5. The `keys` and `addKeys` rules redact matching keys and indices.
6. Value scanning masks substrings of surviving strings without a `keepPaths` match.

Paths start at the event root. Each dot separates a case-sensitive segment.
A segment of `*` matches exactly one object key or array index.
For example, `targets.*.name` addresses every target's display name and
`changes.0.after.email` addresses an object within the first change.
Use `\.`, `\*` or `\\` in a path to match a literal dot, star or backslash.
Double the backslashes in a JavaScript string, as in `'metadata.guest\\.email'` for
the key `guest.email`. Paths match existing JSON locations. They support
one-segment wildcards only and do not match value contents or select changes
by field name. Invalid paths throw during setup with code `redaction_options_invalid`.

The SDK preserves top-level `id` and `action`, the party identifiers listed in
`IDENTIFIER_FIELDS` (with each change's `record` and `commit` identifiers), and `context.operationId`, `context.parentEventId`,
`context.requestId` and `context.traceId`. It reports rules that directly match identifiers once via
`onError` when the client is constructed. An identifier that serializes to a
JSON object or array causes the event to be refused. Matching an entire `actor`,
`impersonator`, `executor`, `tenant`, or target object redacts all its other
fields while preserving its identifiers. Matching `targets` applies that rule
to every target. Malformed scalar party values can be replaced in full.

### Scan values

With default settings, `Authorization: Bearer example-token` becomes
`Authorization: Bearer [redacted]`. The same rules apply to array
entries, change values and other event strings.

| Enabled by default | What is masked |
| --- | --- |
| `jwt` | Three non-empty base64url segments beginning with `eyJ`. |
| `authorization` | In an `Authorization` or `Proxy-Authorization` header, assignment or quoted JSON pair, masks the entire Basic or Bearer token, including padding. Without that context, Basic must decode from Base64 to bytes containing a colon. Bearer must have at least 20 token68 characters before padding and include a digit or a token symbol (`-._~+/`). |
| `privateKey` | A complete PEM private-key block, including its delimiters. |
| `urlCredentials` | A password in `scheme://user:pass@host` or `scheme://:pass@host`, retaining any username. Uses the last `@` in the authority before the host. |
| `apiKey` | Recognized Logbird, GitHub, npm, Stripe, OpenAI, Anthropic, Slack, AWS and Google key formats. |
| `paymentCard` | Luhn-valid candidates with a recognized issuer prefix and length, retaining the last four as `****1111`. Candidates may contain single spaces or hyphens. Prefixes attached to a letter, number, `-`, `_`, `/`, `#` or `+` are treated as part of the preceding identifier or expression. |

The API-key value detector recognizes `lb_ingest_`, `lb_read_`, `tm_ingest_`, `tm_read_`, `gho_`, `ghp_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`, `npm_`, `sk_live_`, `sk_test_`, `rk_live_`, `rk_test_`, `sk-` (including `sk-proj-` and `sk-ant-`), `xoxa-`, `xoxb-`, `xoxp-`, `xoxr-`, `xoxs-`, `xapp-`, `AKIA`, `ASIA`, and `AIza`.
Classic GitHub token bodies must have 36 alphanumeric characters. AWS coverage
is for access key IDs. Unprefixed AWS secret access keys are not detected by value.

Card ranges cover Visa (16 or 19 digits), Mastercard (16), Amex (15),
Discover, JCB and UnionPay (16–19), and Diners Club (14 or 16–19, with
14–19 for prefix 36). The detector leaves all 13-digit values, including
4-prefixed EAN-13 barcodes, as well as Maestro-only ranges and unrelated
Luhn-valid numbers intact. Standalone prose such as `Basic plan renewed` and
`Bearer bond issued` is preserved. Separate numbers may appear beside a card.
If a business identifier shares a supported card shape, use `keepPaths` at its exact location.

Enable the PII detectors individually. `email` retains the first character and
top-level domain (`a***@***.com`). `phone` masks international numbers with
a leading plus and 8–15 digits (`+****0958`). `iban` validates its country,
registered length and mod-97 checksum and
retains the last four characters (`****5432`). `ipv4` masks the first
three octets (`***.***.***.9`).

```ts
const redaction = {
  values: {
    builtins: { paymentCard: false, email: true },
    patterns: [{ pattern: /CUST-[0-9]{6}/, replacement: '[customer]' }],
  },
} satisfies RedactionOptions;
```

Unspecified detectors keep their defaults. Set `builtins: false` to run only
custom value patterns, or `values: false` for key and path redaction alone.
Custom patterns run after the built-ins in array order. The SDK replaces every
non-empty match literally, regardless of the expression's `g` or `y` flags.
Each pattern can use its own replacement and otherwise takes `replacement`
from the redaction options. The built-ins use that same replacement except for
the fixed masks that retain parts of cards or PII. For example,
`keepPaths: ['metadata.routingId', 'metadata.build']` preserves those
locations while their opt-in detectors scan elsewhere.

For portable custom expressions, use case-sensitive literals, explicit
character classes, ordinary groups, alternation and quantifiers. Value-pattern
shorthands `\d`, `\w`, `\s` and their complements use ASCII classes in both
SDKs. Anchors, `.`, `\b`, `\B`, case-insensitive matching, lookbehind,
Unicode properties, named groups and engine-specific flags are outside the
portable subset. Use explicit classes and literal delimiters when sharing a
pattern across SDKs.

The SDK skips value scanning for strings over 65,536 UTF-16 code units to bound
capture-time work. Key and path rules still apply. Use trusted, linear-time
custom expressions and allowlist data at the source for sensitive fields or
formats outside the detectors.

This configuration keeps staff names and email addresses, redacts default secrets
throughout the event, and masks guest personal data in metadata and changes.

```ts
const client = new Logbird({
  endpoint,
  apiKey,
  redaction: {
    addKeys: ['email', 'phone', 'notes', 'name'],
    keepPaths: ['actor.name', 'actor.email', 'impersonator.name', 'impersonator.email'],
  },
});
client.track({
  action: 'guest.updated',
  actor: { id: 'staff_42', name: 'Fictional Operator', email: 'staff@example.invalid' },
  metadata: { guest: { email: 'guest@example.invalid', phone: '555-0100', notes: 'Fictional note' } },
  changes: [{ field: 'guest.email', after: 'guest@example.invalid' }],
});
```

The added names apply to every event location and to change field names, with the
four staff identity exemptions shown here. Filter outgoing data at the source as
well, especially personal data in free text or under other key names.

The exported `redact(options)` helper uses the same rules to produce a redacted
copy and still works as a `beforeSend` hook. Client rules run on the hook result,
so a value already replaced by the hook cannot be recovered by a client
exemption. For hooks that must remain the sole redaction policy, set
`redaction: false`. Redaction operates on the JSON representation, including
values returned by `toJSON`. Supply plain data and serialization methods without
side effects. If a change field comes from a getter, an inherited or
non-enumerable property, a boxed string, a bigint, or a value with a `toJSON`
method, the SDK redacts its change values.

The default rules and literal `addKeys` matching use the same ASCII case rules
in both SDKs. Custom `keys` and `changeFields` run on each platform's regex engine
and agree where the engines interpret the pattern the same way. For example,
`^label$` matches a key ending in a line feed in .NET, where `$` also matches
before a final line feed. JavaScript requires the actual end for this pattern.
For a strict end anchor in a shared expression, use a pattern such as
`^label(?![\s\S])` (equivalent to `^label\z` in .NET). Prefer `addKeys` whenever
a literal substring is enough.

## Standard Webhooks

`signWebhook`, `verifyWebhook`, `generateWebhookSecret` and
`WebhookVerificationError` are exported from `@logbird/sdk`. Signing and verification
are async and use Web Crypto HMAC-SHA256, which Node 20+, browsers and edge runtimes
all provide, so there are no runtime dependencies. Verification computes one HMAC of
the body per secret and compares it with each claimed signature (at most 10) in
constant time.

Verify the **raw body** before parsing it. `verifyWebhook` authenticates the body,
parses it as JSON and returns it as `unknown`, or as the type you pass
(`verifyWebhook<MyType>(…)`); it does not validate the shape:

```ts
import { Hono } from 'hono';
import { verifyWebhook, WebhookVerificationError } from '@logbird/sdk';

const app = new Hono();
const secret = process.env.LOGBIRD_WEBHOOK_SECRET!; // whsec_...; keep on the receiver

app.post('/webhooks/logbird', async (c) => {
  try {
    const event = await verifyWebhook<{ id: string }>({
      payload: await c.req.text(), // never JSON.stringify(await c.req.json())
      headers: c.req.raw.headers,
      secret,
    });
    // Durably enqueue/process event before returning 2xx. Deduplicate using
    // webhook-id within this receiver: retries can carry the same event again.
    console.log(event.id);
    return c.body(null, 204);
  } catch (error) {
    // A bad request: answer 400. Anything else (a malformed secret is a TypeError) is your bug: let it surface.
    if (error instanceof WebhookVerificationError) return c.text('Invalid webhook', 400);
    throw error;
  }
});
```

Headers may be a Fetch `Headers` (or anything with a `get` method) or a plain record
such as Node's `req.headers`; names are case-insensitive, and a webhook header sent
twice counts as missing. The default
timestamp tolerance is 300 seconds in either direction, including the exact edges.
`toleranceSeconds` overrides it; optional `now` is Unix time **in seconds** for a
controlled clock. Keep the receiver's clock synchronized. During rotation, supply
`secrets: [oldSecret, newSecret]` instead of `secret`; any valid `v1` signature
matching any configured secret succeeds. Unknown versions and malformed signatures
are skipped. All configured secrets must be valid `whsec_` base64 keys containing
24–64 bytes, as specified by [Standard Webhooks](https://www.standardwebhooks.com/).

`WebhookVerificationError.reason` is one of `missing_header`, `invalid_timestamp`,
`timestamp_out_of_tolerance`, `no_matching_signature` or `invalid_payload`
(authenticated body is not JSON). A receiver misconfiguration is not a verification
failure: a malformed or missing secret throws a `TypeError`, and an invalid `now` or
`toleranceSeconds` a `RangeError`, so it reaches your error monitoring instead of
answering every delivery with 400. Do not log the raw body, secrets or signature headers on errors.

Senders generate a secret once, store it securely and sign the exact serialized body:

```ts
import { generateWebhookSecret, signWebhook } from '@logbird/sdk';

const secret = generateWebhookSecret(); // whsec_ + 32 random bytes, base64 encoded
// Save this secret securely for the endpoint; do not regenerate it per delivery.
const id = 'evt_example'; // stable across retries; no dots or newlines
const timestamp = Math.floor(Date.now() / 1000); // refresh on each attempt
const payload = JSON.stringify({ action: 'hotel.updated' });
const signature = await signWebhook({ id, timestamp, payload, secrets: [secret] });
const headers = {
  'content-type': 'application/json',
  'webhook-id': id,
  'webhook-timestamp': String(timestamp),
  'webhook-signature': signature,
};
// Send payload unchanged with these headers. During overlap, sign with both secrets.
```

## Requests and workers

`createAudit(options, hostContext, request)` from `@logbird/sdk/integration` captures
stable correlation ids once. Unless an id set on the event or a `requestId` / `operationId`
resolver supplies one, each is a generated UUID, or the inbound `x-logbird-operation` and
`x-request-id` header when you set `useOperationHeader` and `useRequestIdHeader` (both off by
default): any caller can send these headers, so enable them only behind a trusted ingress that sets them itself or strips or overwrites what a client sent. actor/impersonator/tenant/executor/ip/requestId/operationId
resolvers run at each audit call, including after route authentication. Explicit partial
fields skip their resolver, even when undefined. Resolver failures report onError and omit
only that field. audit(action, partial?) synchronously returns the stamped event id and
never awaits delivery; occurredAt is stamped at call time. `audit.pending()` waits for
resolution/tracking, not transport. Adapter shutdown waits for resolution then delivery.
The host owns Node lifecycle hooks; edge adapters use waitUntil.

```ts
import { jobAudit } from '@logbird/sdk/integration';
const parentEventId = audit('export.requested');
const carrier = await audit.carrier({ parentEventId }); // JSON-serializable job data
// On the worker, using job.data.carrier:
const workerAudit = jobAudit({ client, job, carrier: job.data.carrier });
const childId = workerAudit('export.completed');
const nestedCarrier = await workerAudit.carrier({ parentEventId: childId });
await workerAudit.pending();
await client.shutdown();
```

AuditCarrier carries operationId, requestId, traceId, parentEventId, actor, impersonator and tenant.
Treat carriers as trusted internal data, not authentication. Worker executor uses queue/name,
string jobId and attemptsMade + 1. Explicit actor/impersonator/tenant override the carrier; absent actor
uses system/scheduler. No BullMQ dependency is required. Use integration `shutdown(options)`
when pending captures may still exist rather than calling client.shutdown directly.

## Request context, diffs and typed actions

`audit.set(scope)` (on `createAudit`, every adapter's request audit and `jobAudit`) adds to every event recorded
**after** the call: `actor`, `impersonator` and `tenant` replace the resolved value, `metadata` and `context` merge one
level deep (later keys win). The operation, request and trace ids are fixed. Precedence, highest first: the event's own
fields, `set()`, the resolvers, the client's `defaults`. Carriers made afterwards carry the scoped parties and
`parentEventId` (an explicit `context: { parentEventId: undefined }` clears it for both). Values are copied when
`set()` is called, under the same JSON rules as `track` (`toJSON` applied), so changing your objects afterwards reaches
no event or carrier. `set()` never throws: a value that cannot be copied (a BigInt, a cycle, a throwing getter) makes
that call report `capture_failed` and leaves the scope as it was, as does a call that would make everything `set()`
holds larger than 64 KiB of JSON (one budget for parties, metadata and context, so an ordinary event still fits). It takes no `targets`: a target says what one action
acted on, and a request-wide default would put it on the request's other actions.

```ts
audit.set({ tenant: { id: hotel.id }, metadata: { plan: hotel.plan } });
audit('room.rate_changed', { targets: [{ type: 'room', id }], changes: changesBetween(before, after) });
```

`changesBetween(before, after, options?)` returns `changes`. Both records are first copied as JSON sees them (`toJSON`
applied, so a Date is ISO text and a Decimal its JSON), leaving out `ignore`d paths and keeping only `only` paths, also
inside arrays and values recorded whole; a left-out property is never read. Then the differing fields are listed as dot
paths, deep for plain objects up to `maxDepth` (default 5); arrays compared whole (`arrays: 'index'` compares items as
`items.0`). A field on one side only, an empty object or array included, leaves out `before` or `after`; a missing or
non-object record counts as empty. `ignore` and `only` take dot-path patterns where `*` matches one segment (an array
index included, or part of one) and `**` any number: `ignore: ['updatedAt', '*.etag', 'lines.*.note']`. A literal
key containing a dot is not escaped: `a.b` names both the key `"a.b"` and `b` inside `a`. Cycles become
`"[Circular]"`, content nested deeper than 64 levels `"[Truncated]"`, a throwing getter `"[Unreadable]"`; none throws.
Two unreadable values at the same place compare equal. Content deeper than 64 levels is still compared by its JSON, with
`ignore` and `only` applied. When only that deeper content differs, the markers read `"[Truncated before]"` and
`"[Truncated after]"`. The comparison stays local. `toJSON` gets the property name, an array index as text, and `''` for
each record. Elsewhere in an event the same object gets the key it has there (such as `metadata`), never the dot path,
so a `toJSON` that depends on its key can record a different value in `changes`. It returns at most 256 changes (`limit` can lower it); a longer diff is cut and the client warns `changes_truncated`
when the event is sent. It visits at most 100,000 values per call, including deeper content visited only for
comparison. Shared references count once per place. Past that
the rest is `"[Truncated]"` and the warning has `incomplete: true`. Client redaction applies to the values like any other field.

Array slots containing `undefined` compare as `null` and still count toward array length. Convert Maps and Sets
to entries or arrays before comparing them, since ordinary JSON serialization sees both as empty objects.
An empty `changes` array still records the action. To record only edits, call `audit` only when `changes.length`
is positive. The event size limit includes both sides of each change.

When one event changes several records, pass each comparison its record, so every change says which one it belongs to:

```ts
audit('rooms.cleaned', {
  targets: rooms.map(({ after }) => ({ type: 'room', id: after.id })),
  changes: rooms.flatMap(({ before, after }) =>
    changesBetween(before, after, { record: { type: 'room', id: after.id, version: after.version } }),
  ),
});
```

A combined list keeps the `changes_truncated` warnings, one for each cut comparison, as long as it holds the change objects
themselves and not copies such as `{ ...change }`. The server also reports more than 256 changes in total. If you confirmed the write, add `commit: { state: 'committed', id: transactionId }`. Leave it out otherwise: Logbird
never infers it from `outcome`. SDK 0.6.0 has neither. Both need
a server with ClickHouse migration `014_change_attribution.sql` applied; an older one keeps them in the original payload only.

`defineActions({...})` declares an application's actions once (copied and frozen; a declared `targets` list names at
least one type). `typedAudit(audit, actions)` from `@logbird/sdk/integration` makes TypeScript refuse:

- an action outside the catalogue;
- an event without a `targets` array when the entry declares `targets`, or with a target type the entry does not
  declare (`targets` and `optionalTargets`);
- an event without a `changes` array when the entry has `changes: true`.

The compiler cannot see whether each declared target type is present or whether `changes` is empty. With `validate`
(default: `NODE_ENV` set and not `production`) a runtime check reports those, and undeclared target types and unknown
actions from untyped callers, through `onWarning` (`action_targets_missing`, `action_changes_missing`,
`action_targets_unexpected`, `action_unknown`); the event is sent either way. `actions.list()` returns every entry for
generated docs; `typedAudit(...).untyped` is the plain audit. The validator checks the first 64 targets, matching
the server's index. Declare a separate catalogue object with `as const` to preserve literal target types.
If TypeScript expects two arguments, pass the event object with the required targets or changes.

```ts
const actions = defineActions({ 'booking.cancelled': { targets: ['booking'] }, 'room.rate_changed': { targets: ['room'], changes: true } });
const typed = typedAudit(audit, actions);
typed('booking.cancelled', { targets: [{ type: 'booking', id: 'bk_1042' }] });
```

`captureRequest(options, hostContext, request, autoTrack?)` is what the Hono adapter's `autoTrack` uses; other adapters
can use it the same way. `finish(() => ({ path, status?, error?, threw? }))` sends `http.<method>` with `metadata`
`{ path, status?, durationMs, events, error? }`; the callback runs only for a tracked request. `durationMs` ends
when the handler returns and excludes time spent streaming the response afterwards. `events` counts the
request's `audit()` calls; `error` is `summarizeError(error)`: `name`, and `code` when they look like identifiers
(`/^[A-Za-z0-9_.:-]{1,64}$/`, never the message or stack), an HTTP `status`, and the message (256 characters) only with
`includeErrorMessage`. The request event is never a child of another event. With `asParent: true` the request event's
id is allocated at the start and becomes the default `context.parentEventId` of the request's events and carriers, the
operation id is resolved once at the start for the whole tree (a resolver that takes over a second is reported as
`capture_resolver_failed` and the generated id is used), and the request event is dated when the request started;
`skip` then runs before the handler (it sees the request, not the final status). Delivery is not atomic: under queue
pressure an action can be delivered while its request event is dropped as `queue_full`, leaving it pointing at a parent
that was never stored.

`geo: 'cloudflare' | 'vercel' | resolver` fills `context.geo` (`{ country, region?, city? }`, country as ISO 3166-1
alpha-2). `'cloudflare'` reads `cf-ipcountry` and ignores `XX` and `T1`; `'vercel'` reads `x-vercel-ip-country`,
`x-vercel-ip-country-region` and `x-vercel-ip-city` (URL-decoded, used whole up to 128 characters). Off by default.
Whatever its source (preset, resolver, `set()` or the event), a geo field the server would refuse (a country that is not
two upper-case letters, a region or city over 128 characters) is left out with a `geo_invalid` warning.
Geo resolvers contribute only `country`, `region` and `city`. Explicit event and scope objects can also carry
producer fields such as `context.geo.siteCode`. These become searchable attributes, so send only the intended fields.
Turn a preset on only when that edge is the only way in: any other caller can send these headers. The SDK does not
parse `userAgent`; `context.client` (browser, OS, device) is derived on the server, which never overwrites a value you
sent.

## Build your own durable queue

This entry point is not in 0.6.0. [Build the tarballs from a checkout](https://github.com/joodlab/logbird/blob/master/docs/integrating-a-backend.md#install-from-tarballs) to use it.

`@logbird/sdk/delivery` has the two steps [`@logbird/outbox`](../integrations/outbox/README.md) is built on, for a store it
does not support. `eventPreparer(options)` returns a function that fixes an event's id, time and redacted JSON once, or
throws a `LogbirdError`. `deliverEvents(options, events)` sends those bytes in one request, once, and returns a
`delivered`, `rejected` or `unsettled` outcome for each event. It does not retry or split: keep a request within 1000 events
and `MAX_REQUEST_BYTES`, and send an `unsettled` event again with the same bytes, since it may already be stored.
`beforeSend` does not run on this path.

## Event ids and retries

Large numbers: a JavaScript `number` cannot hold integers above 2^53 − 1, and the SDK copies events through JSON.
Send 64-bit ids and long decimals as strings. Numeric entity ids within the safe range (`actor: { id: 42 }`) are fine
and are indexed as `"42"`. See
[numbers and ids](../../docs/integrating-a-backend.md#numbers-and-ids).


An id names one immutable event within a project, across every timestamp. An exact
retry is accepted without inserting or incrementing rollups again. Object keys may
be reordered recursively; array order and string contents must stay identical.
Identity includes the full input, including values outside indexing caps, and the
resolved timestamp. Omitted or invalid `occurredAt` keeps the first receipt's clock.

The SDK generates ids and timestamps once before queuing. If you use deterministic
ids across separate `track()` calls, resend identical content, including `occurredAt`
and `executor.attempt`; a new call otherwise gets a fresh timestamp. A different
event with the same id is rejected with `duplicate_id_conflict: ...`; the original
is kept. Send a correction with a new id and `context.parentEventId` pointing to it.
The SDK calls `onDrop` with the approved rejection code and gives `onError` a count.

`503 ingest_pending` and `503 ingest_unavailable` mean retry unsettled events,
honoring `Retry-After`. Healthy siblings commit before a pending response and remain
idempotent on retry. Pending details include `accepted`, `ids`, `rejected`, `warnings`,
`indices` and `eventIds`. Every index outside `indices` is settled. Each rejected
entry has a `code` plus a code-first explanation in `reason`. On an exact-row storage
parse failure, the server checks every named row alone as a canary. A written
canary is accepted and the rest of that attempt uses bisection; a failed canary permits
exact-row rejection and prefix writes. All share the original isolation budgets
(about three statements per bad row).
The SDK validates the acknowledgement envelope, credits each accepted id once
per occurrence and settles each rejected position once. It retries only the
remaining events with their cached JSON (including id and occurredAt)
in every subset body. Response indices are mapped back to the original events,
so rejections call `onDrop` once per event. Incomplete 503 details keep the
previous retry body, and valid rejections are still reported. A partial 2xx
can settle unambiguous accepted rows. The SDK refuses
to dispatch when four transport operations are still outstanding after cancellation.
After its retry budget, only unsettled events stay
queued and `flush()` rejects. The SDK always sends `Logbird-Retry: subset`. About
five leading bad rows fit per attempt under the server's byte budget; subset retries
converge. An attempt settling events and shrinking the body does not consume
`maxRetries`; total attempts remain bounded by batch length plus retries and five minutes
per send. At that time limit, `flush()` rejects and requeues only unsettled events.
After `beforeSend`, missing, blank or non-string ids (numbers included) get a fresh uuidv7,
as the server would mint; valid string ids stay unchanged so subset retries can match accepted events.

Raw HTTP clients declaring `Logbird-Retry: subset` must honor settled rejections and resend only `details.indices`
or the remaining unsettled events to make progress. Preserve each event's JSON
byte-identically, including id and occurredAt; response indices then refer to the
smaller request. Clients without that capability (old SDKs and raw HTTP without the
header) instead receive terminal 202: proven-bad rows `invalid_event`, written rows
accepted, unchecked rows rejected with distinct code/reason `unverified_after_parse_failure`
and guidance to resend individually if needed. Unchecked rows are not proven invalid.
If other rows still need retry, including ambiguous writes or held-claim conflicts,
everyone gets 503 and unchecked rows stay unresolved. Identical retries skip confirmed
rows; after recovery settles pending writes, the next legacy request reaches terminal 202.
A proxy stripping `Logbird-Retry` safely selects that fallback but rejects unchecked rows;
allow this header through proxies to preserve subset retries.

Every stored attribute key must be valid Unicode; keys beyond the 256-attribute cap are
not stored or checked. Lone surrogates in stored keys are rejected before INSERT as
`invalid_event: Attribute keys must be valid Unicode`. Valid surrogate pairs are kept.
Parse isolation remains defence in depth for unknown future triggers after this validation.

Retry `flush()` later. Unresolved writes recover automatically per project after a
bounded lease and ClickHouse queue drain. An id containing NUL, a lone surrogate,
or more than 256 UTF-16 code units after trimming is rejected individually as
`invalid_event_id`. Earlier releases truncated long ids; this release rejects them.
Use string ids: a numeric id gets a fresh UUID (the SDK mints a uuidv7; raw HTTP
requests get one from the server, with a warning), so convert a numeric source id
with `String(id)` before sending it.

Rejection codes appear in `rejected[].code`; retryable HTTP codes appear in
`error.code`. Every index outside pending `indices` is settled. Use the full
`details` response (`accepted`, `ids`, `rejected`, `warnings`, `indices`, `eventIds`).

| Code | Meaning | What to do / expected timing |
| --- | --- | --- |
| `invalid_event` | Invalid event fields or a proven storage parse failure. | Fix the reported indices in `rejected`. Healthy siblings are accepted (202); all rejected gives `accepted: 0`. |
| `unverified_after_parse_failure` | Isolation stopped before checking this proven-unwritten row. | Terminal 202 fallback without `Logbird-Retry: subset`; resend individually if needed. With the header, unchecked rows stay retryable in `503 ingest_pending`. |
| `invalid_event_id` | Unsafe or oversized string id. | Use valid Unicode without NUL, at most 256 UTF-16 units after trimming. |
| `duplicate_id_conflict` | The id belongs to different content. | Keep the original; send corrections with a new id and context.parentEventId. |
| `stored_event_unreadable` | Retained evidence cannot be compared. | Keep the evidence. Send a correction with a new id; ask the operator to inspect storage. |
| `ingest_pending (503)` | Some writes remain unresolved. | Retry unsettled events with Retry-After: one second for unchecked rows (five seconds when storage also refused rows and no claims are held), about 70 seconds for ambiguity, up to 10 minutes for a ready claim. |
| `ingest_unavailable (503)` | Identity lookup or storage is unavailable. | Retry unsettled events with Retry-After; when storage definitely refused rows and no claims are held, it is five seconds. The operator may need to restore service. |
| `project_busy (503)` | A project maintenance lock is held. | Retry with Retry-After after the current operation releases its lock. |
| `retention_unavailable (503)` | Project data is being rebuilt. | Retry reads with Retry-After. Interrupted repairs resume through the worker; the hourly sweep is the fallback. |

Automatic recovery also runs hourly. Persistent service or permission errors must
be fixed before recovery can settle the claim; honor the server's Retry-After.
