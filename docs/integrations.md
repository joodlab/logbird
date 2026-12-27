# First-party integrations

We maintain integrations for the stacks we use first: Hono, TanStack Start, Vue and Nuxt.
Next.js and NestJS have [examples](#nextjs-and-nestjs) to copy from instead of a package.
[Django, FastAPI and SQLAlchemy](sdk-python.md), [Laravel](../sdks/php/README.md) and [Java](../sdks/java/README.md), with a
[Spring Boot example](../examples/spring-boot/README.md), have SDKs of their own that you use from a checkout.
Express follows when we use it. Generated clients remain deferred;
the adapters on this page use the hand-maintained TypeScript SDK. The [SDK comparison](sdk-compatibility.md) lists
what each SDK does.

For an existing Node service, start with [Integrating an existing backend](integrating-a-backend.md).

## Design

Ingest runs only on servers. Never put an ingest or read key in public runtime config, client
components or browser bundles. Vue only calls an application-owned, authenticated backend.
The backend must authorize the requested tenant/record, including every cursor request.
A project read key is project-wide; a query filter is not authorization.
`trailQuery` never widens a read or silently shortens one: it throws a `TypeError` for a trail with no target, actor,
tenant or query, for a selector key passed without a value (`tenant: session.tenantId` with no tenant id), and for a
trail without `range.from` (pass `range: SERVER_DEFAULT_RANGE` to read the last 24 hours on purpose), and the Vue and TanStack integrations
then report an error instead of fetching. The one exception is the Nuxt composable: it talks only to its own read route,
whose `authorize` decides the scope on the server, so `useAuditTrail({})` sends an empty trail there; the route refuses
a trusted query without `q`. Every read helper first copies its input into a frozen snapshot of strings and numbers,
reading each property once, and refuses a value of the wrong type (`TrailQueryError`, a `TypeError`): selectors and `q`
are strings, range bounds are a `Date`, whole epoch milliseconds or an ISO 8601 string, and containers are plain objects
or class instances (an array, `Date` or `Map` is refused, and so is a `range` with neither bound). The server resolves
an open end (no `to`, or `now` in `q`) for each request, so an ascending trail can gain newer events on later pages.
Whatever its input, `readAuditTrail` never sends a request without a non-blank `q`; pass `q: 'timestamp:*'` to read a
whole project on purpose.
The read helpers require Logbird 0.2.0 or later: against an older server a selector value containing `*` is read as a
prefix, so it can match more than the named tenant, actor or record.

Actor means who caused the action; executor means the API or worker performing it. Resolve
actor and tenant from authenticated server state, never directly from untrusted headers.
Each request gets an operationId and a requestId, and a W3C trace ID when it carries a valid
traceparent. An id set on the event, then a requestId or operationId resolver that returns a
value, take precedence; otherwise the inbound header when its flag is on and its value is at most 256
characters, and a generated UUID last. The SDK reads the inbound
x-logbird-operation and x-request-id headers only with useOperationHeader and
useRequestIdHeader (off by default): any caller can send these headers, so enable them only behind a trusted ingress that sets them itself or strips or overwrites what a client sent. The trace ID comes from a well-formed inbound traceparent (W3C Trace
Context). Any caller can send one, so a trace ID is a correlation hint, not identity, and a trace: search
should be read that way; an ingress that must not trust it should strip or overwrite the header. Propagate operationId and parentEventId explicitly into jobs; this is correlation,
not proof of identity. Forwarded IP headers are deliberately ignored: supply a trusted IP through the optional ip(context) resolver.

The synchronous audit(action, partialEvent) queues an envelope through Logbird.track. It never
awaits delivery. Resolver and capture failures call onError; diagnostic failures cannot crash the host.
SDK transport errors use the SDK's own onError hook. Request context is isolated per request;
partial events can override actor/executor for delegated work and add parentEventId.
Node hosts call the adapter shutdown method on their own lifecycle; no process handlers are installed.
Edge hosts register flush with executionCtx.waitUntil. A returned response alone is not proof of delivery.

Hono exposes c.var.audit and optional non-GET autoTrack (a request summary with status, duration, event count and a safe error summary; `asParent` nests the request's events under it). TanStack exposes request and function
middleware with context.audit; install request middleware once to share correlation across functions.
Nuxt installs a Nitro request plugin and close hook. Its /api/_logbird/events proxy denies by
default: configure a server-only authorization module exporting authorize(event, query) and optional
actor/tenant/executor resolvers. Authorization returns a trusted SearchQuery or false; only the trusted
query is forwarded, allowing enforced tenant scope without unsafe string concatenation.
Vue useAuditTrail accepts a typed fetcher plus reactive selectors/range; it exposes loading, error,
refresh and loadMore, discards stale responses and renders through an optional headless AuditTimeline.

## Durable delivery

The adapters above queue events in memory. [`@logbird/outbox`](../packages/integrations/outbox/README.md) stores an
event in your PostgreSQL transaction instead, delivers it from a worker (a BullMQ one is included), and reports the
backlog, refused events and lost receipts. The outbox keeps the exact bytes of an event and sends them again on every
attempt. Outboxes for other languages are in the [SDK comparison](sdk-compatibility.md#outboxes).

[`examples/transactional-outbox`](../examples/transactional-outbox) runs the whole path. It uses the outbox next to the automatic Prisma adapter, and
shows how to record each change once. The adapter states on each change which record it belongs to and whether its
transaction committed: see [what each change states](../packages/integrations/prisma/README.md#what-each-change-states).

## Showing and investigating history

[`@logbird/embed`](../packages/embed/README.md) shows history inside your product from the browser, with short-lived
viewer tokens instead of a read key. [`@logbird/investigation`](investigation.md) rebuilds what a record held from
captured events. These two and the outbox arrived in 0.7.0: see [how to install them](integrating-a-backend.md#install-the-sdk).

## AI agents

[`@logbird/agents`](../packages/integrations/agents/README.md) records what an AI agent did for a user: the request, the
agent and model, each tool attempt, approvals, changed records and cost. It records ids and codes, not prompts or tool
data, and your application keeps authorizing every call.

[`@logbird/mcp`](../packages/integrations/mcp/README.md) is a read-only MCP server that lets an AI client investigate one
scope of the history. Both can link events to your trace, error and deployment tools.

Version 0.7.0 includes both packages. If npm doesn't list them, [install the release tarballs](integrating-a-backend.md#install-from-tarballs).
`examples/agents` runs them together without services.

## Next.js and NestJS

These examples run from a source checkout only. No package is published for either framework: each has one file of helpers
to copy, and an `AGENTS.md` with instructions for coding agents.

- [`examples/nextjs`](../examples/nextjs): Route Handlers and Server Actions of the App Router.
- [`examples/nestjs`](../examples/nestjs): a middleware, a guard and parameter decorators.
- [`examples/booking-service`](../examples/booking-service): the application both use. It has the session's tenant in every
  query, the event in the same transaction as the change, private fields, and a retried job linked to its request.

## Go

The [Go SDK](../sdks/go/README.md) runs from a source checkout only and has no released version. It stores events in the
PostgreSQL transaction of their change, in the table that `@logbird/outbox` uses, and gives `net/http` requests their
verified identity. [`examples/go-booking`](../examples/go-booking) is the hotel above as a Go service, with a retried job
and history that is limited to the tenant of the session.

## Local examples

See examples/hono, examples/tanstack-start, examples/vue and examples/nuxt. Run one at a time on
4730 with Logbird on 4731. Supply keys through server environment variables only. Examples use
fictional records and are not production authorization policies. See each README for commands.

For whole journeys across six kinds of product, with tenants, roles, retries and exports, see [synthetic pilots](pilots.md).

## Console snippets and maintenance

The in-app setup/key snippets remain in apps/app/src/lib/snippets.ts (search for
`X-Logbird-SDK` if this file moves); they demonstrate direct SDK/HTTP capture. Framework setup
lives in these package READMEs, so integrations do not change the console or copy secret values.
The SDK's structural read types are compile-checked against packages/contracts in read.test.ts.
Run `node --env-file=.env --import tsx scripts/verify-integrations.ts` to provision only a disposable
project, run all examples, assert real readback and remove its keys/events/project in finally.
The runner must have ports 4872/4871 free and uses configured development services. Diagnostics
and runtime results stay in the gitignored `.tmp` directory.

## Outage backpressure

The SDK retains at most `maxQueueSize` queued events (default 10,000), plus one in-flight
batch (at most `batchSize`, default 100). Each event is capped at 256 KiB; this is an event
count limit, not a byte budget. Size the queue for your payloads and memory budget.
`dropPolicy: 'oldest'` (default) keeps recent events; `'newest'` preserves queued history.
`onDrop(event)` reports each overflow discard and `client.dropped` counts them;
`client.queueSize` reports queued events. Exceptions from diagnostic callbacks never escape
`track`. Failed batches re-enter the same bounded queue with the same drop policy.
`track` is best effort; `flush` and `shutdown` reject on delivery failure so callers must
handle them. Call shutdown in the host lifecycle and await it before exiting.

```ts
const client = new Logbird({ endpoint, apiKey, maxQueueSize: 1000,
  dropPolicy: 'oldest', onDrop: () => metrics.increment('audit.dropped') });
```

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
durably inserted. SDK partial rejections invoke `onDrop` for rejected indices and `onError` with reasons. Permanent
HTTP errors (except 429) drop the batch and report; transient failures retain it for retry.

## SDK 0.2 host context and jobs

Request resolvers run lazily per audit call so per-route guards can populate identity.
requestId/operationId resolvers can use host logging context; headers/UUIDs supply stable
fallbacks. Explicit partial fields skip resolution. A failed resolver reports onError and
omits its field while capture continues. Audit now returns the event id synchronously.
Use audit.pending() before direct flush; adapter shutdown and Hono/Nitro edge hooks drain
pending resolutions automatically. No API contract change (SDK-only).

Use client defaults for environment and beforeSend for filtering/redaction; disabled local
clients require `enabled: false` when no key is configured. See [SDK README](../packages/sdk/README.md)
for merge rules, fail-closed hooks, redaction patterns and carrier/jobAudit examples.
The verification runner also exercises a global Hono capture with late route identity,
host request IDs, redacted attributes/raw payload, and worker causation/attempt readback.

For event identity and retry semantics, see [Event ids and retries](concepts.md#event-ids-and-retries).
Deterministic ids require stable content, including occurredAt and executor.attempt;
corrections use a fresh id and context.parentEventId.
