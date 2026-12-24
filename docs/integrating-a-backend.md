# Integrating an existing backend

Send audit events from your Node backend after an authorized business operation
commits. Keep credentials on the server. Start with a few meaningful actions and
verify their stored contents before expanding coverage.

For a TypeScript backend with Hono, Prisma or BullMQ, the [Logbird CLI](../packages/cli/README.md) can generate this
setup for review and check in CI that new writes record an event.

Using C# and .NET? Start with [Logbird for .NET](sdk-dotnet.md). Using Python? Start with
[Logbird for Python](sdk-python.md). [Go](../sdks/go/README.md),
[PHP and Laravel](../sdks/php/README.md) and [Java](../sdks/java/README.md) have SDKs to use from a checkout. The advice below on what to record and how to model events applies to all of them.

## Configure delivery

Create a project and ingest key in Logbird. Set these server environment variables:

```sh
LOGBIRD_ENDPOINT=https://audit.example.com
LOGBIRD_INGEST_KEY=<project ingest key>
```

`LOGBIRD_ENDPOINT` is your public Logbird origin without `/v1/events`. This application
variable is passed to `endpoint`; the SDK does not read it automatically.

### Install the SDK

```sh
npm install --save-exact @logbird/sdk@0.6.0
# or
pnpm add --save-exact @logbird/sdk@0.6.0
```

For Hono, add `@logbird/hono@0.6.0` to the same command. The registry also lists
`@logbird/vue`, `@logbird/nuxt` and `@logbird/tanstack-start` at 0.6.0. Keep all Logbird
packages on the same version and commit your lockfile.

Get `@logbird/prisma@0.6.0` from the [v0.6.0 release](https://github.com/joodlab/logbird/releases/tag/v0.6.0)
using the [tarball instructions](#install-from-tarballs). This version is unavailable on npm.
For later releases, check
`pnpm view @logbird/prisma versions` before installing from npm.

`@logbird/outbox`, `@logbird/investigation`, `@logbird/embed`, `@logbird/cli`, `@logbird/agents`, `@logbird/mcp`, the SDK's `@logbird/sdk/delivery`
entry point, `changeTerm`, and `record` and `commit` on a change, also from `@logbird/prisma`, are not in 0.6.0, on npm or on its GitHub Release. Until a release carries them,
[build the tarballs from a checkout](#install-from-tarballs).

#### Requirements for 0.6.0

- The SDK, Hono, Vue and Prisma packages require Node 20+. Nuxt requires Node
  `^20.19.0 || >=22.12.0` and TanStack Start requires Node `>=22.12.0`. Check your
  framework's Node requirements too.
- All packages use ES modules. Load them with `import`.
- TypeScript: the declarations of `@logbird/sdk`, `@logbird/hono` and `@logbird/prisma` are checked with
  TypeScript 6 and 7 under `strict` and `skipLibCheck: false`, with `moduleResolution`
  `nodenext` and `bundler`. `@logbird/vue`, `@logbird/nuxt` and `@logbird/tanstack-start`
  are checked with TypeScript 6 and 7 under `bundler` resolution with `skipLibCheck: true`
  (Nuxt projects resolve that way).
- `@logbird/hono`: hono 4.12.3 or later in 4.x (its peer dependency).

#### Initialize the client

```ts
import { Logbird } from '@logbird/sdk';

const audit = new Logbird({
  endpoint: process.env.LOGBIRD_ENDPOINT!,
  apiKey: process.env.LOGBIRD_INGEST_KEY!,
  redaction: {
    addKeys: ['email', 'phone', 'notes', 'name'],
    keepPaths: ['actor.name', 'actor.email', 'impersonator.name', 'impersonator.email'],
  },
  maxQueueSize: 1000,
  onError: () => console.warn('Audit delivery failed'),
  onDrop: () => console.warn('Audit event dropped'),
});
```

Validate required configuration at startup. To disable capture deliberately in
development, pass `enabled: false`. Never log keys, request headers, raw events or
SDK error objects that may contain sensitive details.

#### Install from tarballs

For a released version, use its [GitHub Release](https://github.com/joodlab/logbird/releases)
tarballs and `SHA256SUMS`. Replace `X.Y.Z` with the release version throughout. For Prisma,
use `logbird-prisma-X.Y.Z.tgz` and `@logbird/prisma` in place of the Hono tarball and adapter
in steps 1 and 2. Keep your application's `@prisma/client` (6.x or 7.x) in place of `hono`.

To test unreleased APIs, [set up the workspace](../CONTRIBUTING.md) at the desired commit.
From its root, run `node scripts/npm-release-assets.mjs pack .tmp/npm` with an empty or absent
output folder. Copy the required tarballs and `SHA256SUMS` from that folder into your app's
`vendor/logbird/`. Skip the downloads in step 1 and verify the local checksums. Use packages
from the same build even if their version numbers match a published release.

**1. Download and verify.** From your project root, with the version you want:

```sh
version=X.Y.Z
base="https://github.com/joodlab/logbird/releases/download/v$version"
mkdir -p vendor/logbird && cd vendor/logbird &&
  curl -fsSLO "$base/SHA256SUMS" &&
  curl -fsSLO "$base/logbird-sdk-$version.tgz" &&
  curl -fsSLO "$base/logbird-hono-$version.tgz" &&
  grep " logbird-sdk-$version.tgz\$" SHA256SUMS | sha256sum --check &&
  grep " logbird-hono-$version.tgz\$" SHA256SUMS | sha256sum --check &&
  cd ../..
```

Without the Hono integration, leave out its two lines: one `curl` and one
`grep … | sha256sum --check` line per tarball. On macOS, use `shasum -a 256 --check` for `sha256sum --check`. Each
tarball must print `OK`. The chain stops at a failed download, a mismatch, or a tarball
that `SHA256SUMS` does not list (`sha256sum` refuses an empty check), and you must not
install from that folder until it passes. Commit `vendor/logbird/` with your project: the
build then installs the same bytes every time and never depends on GitHub being reachable.

**2. Depend on the files.** `@logbird/hono` (like every integration) depends on
`@logbird/sdk` at exactly its own version. An override
points that dependency at the same tarball, so your code and the integration share one SDK.
In `package.json`, next to your application's own `hono` (4.12.3 or later in 4.x; the
install check uses exactly this manifest with hono 4.13.21):

```json
{
  "dependencies": {
    "@logbird/sdk": "file:vendor/logbird/logbird-sdk-X.Y.Z.tgz",
    "@logbird/hono": "file:vendor/logbird/logbird-hono-X.Y.Z.tgz",
    "hono": "4.13.21"
  }
}
```

With **pnpm**, put the override in `pnpm-workspace.yaml` next to `package.json` (create the
file if you have none; in a pnpm workspace, use the root one with a path from the root).
pnpm 10 and 12 both read it there; pnpm 12 ignores a `pnpm.overrides` field in `package.json`.

```yaml
overrides:
  '@logbird/sdk': file:vendor/logbird/logbird-sdk-X.Y.Z.tgz
```

With **npm**, add it to `package.json`:

```json
{
  "overrides": {
    "@logbird/sdk": "file:vendor/logbird/logbird-sdk-X.Y.Z.tgz"
  }
}
```

With the SDK alone you need no override: `pnpm add ./vendor/logbird/logbird-sdk-X.Y.Z.tgz`
(or `npm install …`) writes the `file:` dependency for you.

For Vue, Nuxt, TanStack Start, the outbox, investigation or embed, use the matching tarball and the same SDK override.
`bullmq` (for `@logbird/outbox/bullmq`) and `react` or `vue` (for `@logbird/embed/react` and `/vue`) are optional
peers: npm and pnpm do not install them for you. BullMQ 6 also needs `ioredis`.
Nuxt also depends on `@logbird/vue`. Verify `logbird-vue-X.Y.Z.tgz` and override
`@logbird/vue` to its local file alongside the SDK override.

**3. Install and commit the lockfile.** Run `pnpm install` or `npm install`. The lockfile
records each tarball with its SHA-512 integrity (`integrity: sha512-…`), and later installs
with `pnpm install --frozen-lockfile` or `npm ci` refuse a tarball whose bytes differ
(`ERR_PNPM_TARBALL_INTEGRITY`, `EINTEGRITY`). To tie that value to the verified download,
`openssl dgst -sha512 -binary vendor/logbird/logbird-sdk-X.Y.Z.tgz | openssl base64 -A`
prints what follows `sha512-`.

To upgrade, download and verify the new version, change the version in the file names
(dependencies and overrides), delete the old tarballs and install again.

Pointing the dependencies and overrides straight at the Release URLs
(`https://github.com/joodlab/logbird/releases/download/vX.Y.Z/logbird-sdk-X.Y.Z.tgz`)
also works with pnpm 10 and with npm, where npm 12 needs `allow-remote=root` in the
project's `.npmrc` (it refuses URL dependencies by default). With an integration, pnpm 12
refuses it (`ERR_PNPM_EXOTIC_SUBDEP`: the override makes the integration's SDK a
sub-dependency resolved from a URL), and turning its `blockExoticSubdeps` protection off is
not worth it. For `@logbird/sdk` alone (a direct dependency, no override) pnpm 12 accepts
the URL: `pnpm add <URL>`, or `npm install <URL>` with `allow-remote=root`. The lockfile
then pins the tarball's integrity just the same. The downloaded files work with every one
of them and keep builds independent of GitHub being reachable.

#### pnpm 11 workspaces

Verify the tarball as above, then commit it under the package that uses it, for example
`packages/app/vendor/logbird/logbird-sdk-X.Y.Z.tgz`. Use `file:vendor/logbird/logbird-sdk-X.Y.Z.tgz`
in `packages/app/package.json` and commit the workspace lockfile.

If Docker installs from a pruned directory that contains only manifests and the lockfile,
copy the app's `vendor/` directory into the install stage first. With the full workspace as
the Docker build context and the pruned workspace root as the working directory, add these lines
after copying the manifests and lockfile.

```dockerfile
COPY packages/app/vendor/ ./packages/app/vendor/
RUN pnpm install --frozen-lockfile
```

With pnpm 11.8.0, a clean frozen install failed with `ENOENT` when the tarball was missing
from the path in the lockfile.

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

## Model the event

| Field | Meaning | Example |
| --- | --- | --- |
| `action` | Stable name for what happened; the only required field | `document.updated` |
| `actor` | Who initiated it, resolved from authenticated state | A user ID or scheduler |
| `executor` | API or worker performing the change | API ID, job ID and attempt |
| `tenant` | Business scope, resolved after authorization | `tenant_demo` |
| `targets` | Affected records | Document ID and safe display name |
| `context.operationId` | Correlation across a request and its jobs | A UUID carried through job data |
| `context.parentEventId` | The event that caused this event | The request event ID |
| `source` | Upstream system supplying the change. Values beginning with `logbird-` are reserved for events Logbird generates (sample data, console tests): they are stored, but do not count toward the Setup integration steps, and removing sample data deletes rows tagged `logbird-sample`. | `catalog-service` |
| `changes` | Allowed before/after values | Draft changing to published |

Copy only allowlisted fields. Avoid request bodies, session objects, customer
messages and full database rows. Prefer IDs over personal information.
The SDK redacts common secret keys and recognizable secret substrings by
default, after `beforeSend` and before checking the outgoing JSON size.
For example, `Authorization: Bearer example-token` inside a note becomes
`Authorization: Bearer [redacted]`. Email, international phone numbers, IBANs and IPv4
addresses remain available for audit attribution unless you opt into their
value detectors or apply key and path rules. The configuration above also
redacts keys containing `email`, `phone`, `notes`, or `name` wherever they occur,
while keeping the staff names and emails at the four listed paths. A change
whose `field` is `guest.email` has its present `before` and `after` values replaced
and keeps the field name. The extra key names are literal substrings that ignore
ASCII case. Use `paths` to redact a specific location such as
`metadata.guest.contact` regardless of its key. A `keepPaths` exemption skips
key matches and value scans at the exact path. Descendants still get checked.
Inspect the stored raw payload as well as indexed attributes.
See [SDK redaction options](../packages/sdk/README.md#redaction).

### What search can find

Logbird keeps each event twice: the event exactly as sent (the stored payload, which event
detail returns unless a field mask hides it, and which the complete `jsonl-evidence` export
carries; CSV and normalized JSONL exports carry the indexed fields) and a search index built
from it. Search, filters and facets read the index, which has caps (lengths count UTF-16
code units, so a character outside the Basic Multilingual Plane, such as most emoji, counts
as two):

- **Known fields** are indexed columns, each cut to a length: `action` 200 characters,
  `description` 4,096, `source` 128, `environment` 64, `outcome` and `severity` 32; the
  ids of the actor, impersonator, executor, tenant, targets and `context` 256; names and
  the actor's email 512; types 64; `context.ip` 64 and `context.userAgent` 1,024.
- **Targets and changes:** the first 64 `targets` and the first 256 `changes` (a change's
  `field`, up to 256, and its `before` and `after`; other keys on a change entry are not indexed).
- **Every other field is an attribute**, found by its dotted path (`metadata.plan:pro`):
  `metadata` and any other top-level field you add, extra keys on `actor`, `impersonator`,
  `executor`, `tenant` and `context` (`actor.department`), and extra keys on a target
  (`targets.0.status`). Objects are flattened up to six path segments; an array, or an
  object deeper than that, is indexed as its JSON text. An event indexes at most 256
  attributes from your fields, taken in this order: your top-level fields in the order they
  appear, then the extra party and context keys, then the extra target keys (Logbird may add
  its own `logbird.occurredAt.rejected` beyond them). A text value keeps its first 2 KB
  (2,048 bytes); a number is indexed whole or, if its exact spelling is longer than 2,044
  characters, not at all (see [numbers and ids](#numbers-and-ids)).

Anything past a cap is not searchable, but it is not lost: the stored payload keeps the
whole event (up to the 256 KB event limit; a larger event is rejected and the SDK reports
it through `onError`). For example:

```ts
audit.track({
  action: 'settings.imported',
  targets: [{ type: 'workspace', id: 'ws_7' }],
  metadata: {
    importer: 'nightly-feed', // attribute 1: metadata.importer:nightly-feed
    settings: importedSettings, // 300 keys: attributes 2 to 256 are its first 255
  },
});
```

`metadata.importer:nightly-feed` finds the event, and so does `metadata.settings.locale:fr`
when `locale` is among the first 255 settings keys. The last 45 keys are past the cap:
searching for them finds nothing, while event detail and the `jsonl-evidence` export still
show all 300. Put
what people will search for in short fields of their own, or record one event per record
changed with the record as a target, rather than deep in a long object or list.

### Numbers and ids

Logbird stores every number with its exact value, including 64-bit integers and long
decimals, and returns them as JSON numbers with those digits (the spelling may change:
`19.90` comes back as `19.9`, `1e3` as `1000`). Search matches them exactly:
`metadata.orderId:9007199254740993`. Equality on a number is exact; greater-than and
less-than comparisons (`metadata.orderId:>9007199254740992`) compare at double precision,
so for 64-bit ids use equality. Entity ids may be numbers, so integer primary keys
work as sent. A numeric id is stored as the plain decimal text of its exact value (`42`,
`42.0` and `4.2e1` are all stored as `"42"`) when that adds at most 32 zeros to its
digits and is at most 254 characters long; otherwise as its scientific spelling (`1e33`,
`1e300`) when that is at most 254 characters; otherwise the id is not indexed (never
truncated: a longer string id cut to the 256-character cap can never equal an indexed
number), and such a target, with its extra fields, is left out of the record columns
and attributes. The spelling depends only on the value, never on how it was sent.
Numeric attribute values follow the same rule with a 2,044-character limit (string
values are cut at 2 KB). A composite
attribute value (an array, or an object deeper than the flattening limit) is indexed as
its first 2 KB; a number cut by that limit is left out of the indexed copy instead of
keeping partial digits; digits inside strings are text and follow the usual 2 KB prefix
(cut at a UTF-8 boundary, so a character at the edge, including U+FFFD, can drop). The normalized `executor.attempt` is the whole part of its exact
value. A string id is indexed as sent, with surrounding whitespace trimmed and a
256-character cap (the original payload always keeps it exactly). An event nested more
than 1,000 levels deep that holds a number a double cannot keep (anywhere in the event)
is rejected on its own
(`invalid_event: numbers nested deeper than 1,000 levels cannot be stored exactly`); its
siblings in the batch are stored. An event's own `id` must be a string (a numeric event
id gets a fresh id and a warning).

Send `occurredAt` as an ISO-8601 string or as an integer number of epoch milliseconds,
never as a fractional epoch value: a sub-millisecond fraction (`1763800000000.99999`)
is resolved at double precision and can land on the next millisecond.

JavaScript numbers cannot hold integers above 2^53 − 1 (`Number.MAX_SAFE_INTEGER`):
`9007199254740993` is already `9007199254740992` in your process before any SDK sees it.
From TypeScript, send such ids **as strings** (`String(row.id)` from a `bigint` or a
database driver's string mode). The TypeScript SDK copies events through JSON, so it does
not carry `JSON.rawJSON` values or other exact-number wrappers; use strings. Backends with
exact 64-bit types (.NET `long` and `decimal`, Java `long`, Go `int64`) can send numbers
directly over HTTP. Logbird never rounds a number it stores; what a client rounded
before sending cannot be recovered.

An event first stored before this release that contains such a number had its digits
rounded; a retry of it now answers `duplicate_id_conflict` (its content differs from what
was stored). Retries normally happen within minutes, so this only affects retries across
the upgrade.

## Capture a committed change

Call this helper from an existing authenticated route after its write commits.
The caller resolves identity and tenant after checking access to the document.
The example supplies no authentication implementation.

```ts
import { uuidv7 } from '@logbird/sdk';

function recordDocumentUpdate(input: {
  eventId: string;
  occurredAt: string;
  operationId: string;
  userId: string;
  tenantId: string;
  documentId: string;
  previousStatus: string;
  status: string;
}) {
  audit.track({
    id: input.eventId,
    occurredAt: input.occurredAt,
    action: 'document.updated',
    actor: { type: 'user', id: input.userId },
    executor: { type: 'api', id: 'api-server' },
    tenant: { id: input.tenantId },
    targets: [{ type: 'document', id: input.documentId }],
    source: 'document-service',
    context: { operationId: input.operationId },
    changes: [{ field: 'status', before: input.previousStatus, after: input.status }],
  });
}

// Called by the authenticated update handler after each document change commits.
function onDocumentChangeCommitted(
  change: Omit<Parameters<typeof recordDocumentUpdate>[0], 'eventId' | 'occurredAt'>,
) {
  recordDocumentUpdate({
    ...change,
    eventId: uuidv7(),
    occurredAt: new Date().toISOString(),
  });
}
```

Use the SDK's exported `uuidv7()` to generate the event ID, and generate its timestamp once per committed change. Persist both with
the event if delivery will be replayed. Carry the initiating actor, operation ID
and parent event ID through trusted job data; the worker records its own executor
and attempt. See the [Hono adapter](../packages/integrations/hono/README.md) and
[worker guide](../packages/sdk/README.md#requests-and-workers).

### Capture Prisma writes

Use [`@logbird/prisma`](../packages/integrations/prisma/README.md) to capture
top-level model writes with Prisma Client 6 or 7. Classify each model as
`full`, `summary` or `skip`, and use an allowlist or names-only mode for fields
containing customer text. Wrap request writes in `withPrismaAudit(audit, run)` to
inherit your backend integration's actor, tenant and correlation. Writes made
outside request scope can use a configured system actor.

The extended client's `$transaction` buffers writes until settlement. Events
with `outcome: 'unknown'` and `metadata.transaction: 'uncommitted-unknown'`
preserve observed writes when the commit cannot be established. Examples
include a caught statement error, raw transaction control, an executed write
followed by a rejecting query hook, or unavailable transaction metadata.
Native savepoints follow the enclosing transaction. Raw SQL writes and nested
model writes require explicit events.

Capture uses stored scalar values under the configured field policy.
Computed result transformations and read policies added on a derived client
do not protect audit values. An explicit
`defaultCapture: { capture: 'full' }` captures values for unclassified models.
See the package README for before-read costs and identity handling.

## Recipes

These use the request-scoped `audit` of an adapter (`c.var.audit` in Hono, `context.audit` in TanStack Start,
`event.context.audit` in Nuxt) or of `jobAudit`. Logbird records one event per business action and never samples;
these helpers only make each event carry more without repeating yourself.

### Request summary

`autoTrack` sends one `http.<method>` event per tracked request (POST, PUT, PATCH and DELETE by default), after the
handler. Its `metadata` holds `path`, `status`, `durationMs`, `events` (how many `audit()` calls the request made) and,
when the handler threw, `error: { name, code?, status? }`: the `code` and HTTP `status` of the error when it has them,
never the stack, and the message only with `includeErrorMessage: true` (cut to 256 characters). With
`asParent: true` the request event's id is allocated when the request starts and becomes the `context.parentEventId` of
the request's other events, so the console's operation tree shows the request with its actions under it. Delivery is
not atomic: under queue pressure an action can be delivered while its request event is dropped as `queue_full`.

`audit.set()` adds context to every **later** event of the request, the request event included:

```ts
const capture = logbird({ client, actor, tenant, autoTrack: { asParent: true } });
app.use(capture);
app.use('/hotels/:hotelId/*', async (c, next) => {
  c.var.audit.set({ metadata: { hotelId: c.req.param('hotelId'), plan: 'pro' } });
  await next();
});
```

Precedence, highest first: the event's own fields, `set()`, the capture resolvers (`actor`, `tenant`, `ip`, `geo`, …),
the client's `defaults`. `set()` replaces `actor`, `impersonator` and `tenant` and merges `metadata` and `context` one
level deep; the operation, request and trace ids cannot be changed. There is no request-wide `targets`: a target says
what one action acted on, and a default would attach it to every other action of the request.

### Diff on update

```ts
import { changesBetween } from '@logbird/sdk';

const before = await rooms.find(id);
const after = await rooms.update(id, input);
c.var.audit('room.updated', {
  targets: [{ type: 'room', id }],
  changes: changesBetween(before, after, { ignore: ['updatedAt', '*.etag'] }),
});
```

Nested plain objects become dot paths (`address.city`) up to `maxDepth` (5); arrays are compared whole unless
`arrays: 'index'`; Dates are compared by time and recorded as ISO text; an added or removed field has no `before` or
`after`, also for an empty object or array. `ignore` and `only` also apply inside arrays and values recorded whole, and
a left-out property is never read. At most 256 changes (what the server indexes) are returned; past that the client
reports `changes_truncated` through `onWarning`. The values are copied when you call it and are redacted by the
client like every other field when the event is sent, so leave out what must never be stored with `ignore`.

### Typed action catalogue

```ts
import { defineActions } from '@logbird/sdk';
import { typedAudit } from '@logbird/sdk/integration';

export const actions = defineActions({
  'booking.cancelled': { targets: ['booking'], description: 'A guest or the hotel cancelled a booking.' },
  'room.rate_changed': { targets: ['room'], changes: true },
});

const audit = typedAudit(c.var.audit, actions);
audit('booking.cancelled', { targets: [{ type: 'booking', id: booking.id }] });
audit('booking.canceled'); // TypeScript error: not in the catalogue
```

What the compiler rejects: an action outside the catalogue; for an entry with `targets`, an event without a `targets`
array or with a target type the entry does not declare (`optionalTargets` adds allowed types); for `changes: true`, an
event without a `changes` array. It cannot see whether each declared type is present or the arrays are empty: in
development (`NODE_ENV` set and not `production`) a runtime check reports that, and undeclared types from untyped
callers, through `onWarning` (`action_targets_missing`, `action_targets_unexpected`, `action_changes_missing`,
`action_unknown`); the event is sent as given and nothing throws. `actions.list()` returns every action for generated
docs.

### Country from a trusted edge

`geo: 'cloudflare'` (country from `cf-ipcountry`) or `geo: 'vercel'` (country, region and city from the
`x-vercel-ip-*` headers) fills `context.geo`; a function computes it instead. It is off by default. A geo field the
server would refuse is left out with a `geo_invalid` warning rather than failing the event. Turn a preset on
only when that edge is the only way in, since it overwrites these headers on every request; reached any other way, any
caller can send them. The SDK sends `context.userAgent` as before; the browser, OS and device in `context.client` are
derived on the server.

## Fail-open delivery and retries

`track()` queues synchronously and never throws; it does not wait for storage.
Keep delivery failure separate from a committed business change's success.
Monitor errors, drops and queue size without logging payloads. The bounded queue
is in memory: overflow and process crashes can lose events. When an event must
survive those, store it in the business transaction with
[`@logbird/outbox`](../packages/integrations/outbox/README.md) (PostgreSQL, with
node-postgres or Prisma), which also reports what has not been delivered.

The SDK retries network failures, 429 and 5xx with backoff and jitter. It retains
the identical serialized event, including ID, timestamp and job attempt. After
the retry budget, `flush()` rejects and only unsettled events remain queued; retry later.
Non-retryable HTTP 4xx responses (all except 429) drop remaining unsettled events and
invoke `onDrop` for each plus `onError`; `flush()` then continues. Successful
responses can still reject individual events, reported through the same callbacks.
Monitor both callbacks with safe messages, without logging their event/error arguments.

On graceful shutdown, stop accepting requests, finish in-flight work, then await
`audit.shutdown()` within your host's shutdown budget and handle rejection.
Your backend's HTTP response alone does not prove audit delivery.

An ID identifies one immutable event within a project while retained. Exact
retries do not add rows or increment rollups; different content with the same ID
is rejected as `duplicate_id_conflict`. Corrections use a new ID and may reference
the original through `context.parentEventId`. See [event identity](ingest-identity.md).

## Send through HTTP instead

Save an envelope as `event.json`, keeping its ID and timestamp stable for retries:

```json
{
  "id": "document-demo-update-1",
  "occurredAt": "2026-11-08T10:00:00.000Z",
  "action": "document.updated",
  "actor": { "type": "user", "id": "user_demo" },
  "targets": [{ "type": "document", "id": "document_demo" }],
  "context": { "operationId": "operation_demo" },
  "source": "document-service"
}
```

```sh
curl --fail-with-body "$LOGBIRD_ENDPOINT/v1/events" \
  -H "Authorization: Bearer $LOGBIRD_INGEST_KEY" \
  -H 'Content-Type: application/json' \
  --data-binary @event.json
```

Use a current timestamp when creating an event. Send a single event, an array or
`{ "events": [...] }` with at most 1000 entries. Limits are 256 KB per event and
5 MB per request (256 * 1024 and 5 * 1024 * 1024 bytes). An event over 256 KB is
rejected on its own and the rest of the batch is stored; an otherwise valid event gets
`invalid_event: event exceeds 256 KB` (a missing `action` or an unsafe `id` is reported
first); more than 1000 events or more than 5 MB refuses the whole request with
`413 payload_too_large`. Inspect even a 202 response:
`rejected` lists individual failures and `warnings` reports normalization, including
one entry per cut of a stored event: `targets_truncated` when fewer targets are indexed than were sent (more than 64,
or a numeric id too long to index), `changes_truncated` for more than 256 changes, and `change_fields_truncated` when,
among the first 256 changes, a field name is longer than 256 UTF-16 code units after trimming. The event is stored
whole; later entries add nothing to the index. See [limits](limits.md).
Definite native storage parse failures are isolated into `invalid_event` rejections
with zero-based indices and code-first reasons. Healthy siblings remain accepted;
the server checks every named row alone as a canary, then inserts the parse-proven
prefix before continuing with the suffix. If the canary writes, it is accepted and
the rest of the attempt uses bisection. Canary and prefix writes consume the same budgets,
at about three statements per bad row.
An all-rejected batch still returns 202 with `accepted: 0`. Isolation is bounded; if
it runs out of its 64-extra-statement, four-original-body byte budget for additional
statements, ten-second wall-clock or lease budget,
unchecked, proven-unwritten events release their claims. Clients declaring exactly
`Logbird-Retry: subset` receive them as retryable `503 ingest_pending` indices with
settled 202 fields; unresolved-only Retry-After is one second. About five leading bad
rows fit per attempt under the byte budget, so capable clients converge via subset retries.
Every other client (including old SDKs and raw HTTP without the header) gets terminal
202 instead: proven-bad rows use `invalid_event`, written rows are accepted, unchecked
rows use distinct code/reason `unverified_after_parse_failure` with guidance to resend
individually if needed. Unchecked rows are not proven invalid.
Ambiguous siblings keep their claims and determine lease-aware Retry-After.
If ambiguous writes, held-claim conflicts or other failures still need retry, everyone
gets 503 and unchecked rows remain unresolved; they are not rejected inside that 503.
Identical retries skip confirmed rows, recovery resolves pending writes, and once
nothing else needs retry, the next legacy request returns terminal 202.
A `503 ingest_pending` response means some immutable event IDs are still being
settled. Its `details` include the settled 202 response fields plus pending
`indices` (zero-based batch positions) and `eventIds`; every index outside
`indices` is settled. Retry the saved events on transient errors and honor
`Retry-After`; do not mark pending outbox entries delivered. The SDK retries the
previous body unless complete 503 details settle some events; then its next attempt
resends only unsettled events. It caches each event's serialized JSON once per send,
preserving every event byte-identically (including id and occurredAt), and maps each
response's indices back to the original events. Incomplete or malformed details
keep the previous body unchanged. The SDK sends individually rejected rows to
`onDrop` once per send, including rejections on a 503. With the capability header
preserved, unchecked healthy rows stay retryable. After retry exhaustion (`onError`),
only unsettled events are requeued.
Attempts that settle events and shrink the body do not consume `maxRetries`;
total attempts remain bounded by batch length plus retries and five minutes per send.
Fix permanent validation failures instead of retrying indefinitely.

For raw HTTP clients opting into `Logbird-Retry: subset`, honor settled rejections and resend only `details.indices`
(or the remaining unsettled events), keeping each event's JSON byte-identical,
including id and occurredAt. Indices in the next response refer to that smaller
request. This makes progress through isolation limits. A proxy that strips the header
causes safe fallback to terminal 202, but unchecked rows are rejected; allow `Logbird-Retry`
through your proxies to retain subset retry. Definite non-parse storage failures with no held
claims use a five-second Retry-After; claim-held responses retain lease-aware timing.

Search columns use `toWellFormed()` to replace invalid Unicode, including changes,
target arrays and rejected occurredAt copies. Payload and v1 identity retain raw
input. Every stored attribute key must be valid Unicode; keys beyond the 256-attribute cap
are not stored or checked. Stored keys containing a lone surrogate are rejected before INSERT
as `invalid_event: Attribute keys must be valid Unicode`; valid pairs remain verbatim.
After #153 there is no known public parse-isolation trigger. Isolation remains defence
in depth for unknown future triggers, tested with injected storage faults before real INSERTs.

Verify the event in the console by ID, actor, target and operation ID. Exercise
repeated delivery, an outage and shutdown with fictional data. If customers read
history, keep read keys server-side and authorize tenant and target on every
request, including cursor requests. A search filter alone is not authorization.
See [framework integrations](integrations.md).

## Read the history back

To rebuild a record's complete history from what you send (time window, paging, who did it, what changed, causation,
cuts and late arrivals), follow [Read a record's whole history back](reading-history.md).

## Show customers their own audit trail

To show each business or website only its own events, keep one `read` key on your server and mint short-lived
viewer tokens for each dashboard view. The server enforces the scope on search, detail, facets and export. See
[scoped read access](scoped-read-access.md).
