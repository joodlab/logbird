# Logbird — product & technical spec (v0)

Logbird is an **open-source (MIT), self-hostable audit-log / activity-history platform** with a hosted cloud
offering (same model as our reference app: one codebase, self-host or cloud). Products send events through an SDK or HTTP
API; Logbird stores them in ClickHouse, keeps them for a per-project retention window, and gives the operating
team a fast console to search, follow and understand *who did what, to which record, through which worker, and
what changed*.

> Audience: developers / operators of the product that sends events (for example, a hospitality software team). It is **not** an
> end-customer portal. Products that want to show history to their own users consume the read API.

## 1. Principles

1. **Accept anything.** Any JSON object with an `action` string is a valid event. Nothing is rejected for missing
   recommended fields. We *recommend* an envelope (§3) and surface a per-event **conformance score** so teams can
   improve their instrumentation, but we never drop data for being off-standard.
2. **Capture is the client's job.** We ship an SDK, docs and recommended patterns. The guarantee starts at our
   `202`: once acknowledged, an event is durably in ClickHouse and searchable within seconds.
3. **History starts the day capture starts.** Logbird never invents or backfills events: nothing is written into the
   history to stand for something that was not captured. Tools may reconstruct what a record held from captured facts,
   such as explicit commit statements and checkpoints. Every reconstructed value cites the evidence it rests on, and
   what the evidence does not establish is reported as such, never guessed.
4. **Retention = permanent deletion.** Each project has `retentionDays`; older events are deleted for good.
   Lowering retention requires typing the project slug and immediately purges data beyond the new window.
5. **Dogfood.** Logbird records its own management actions (project created, key created/revoked, retention
   changed, member invited…) as events into a per-organization *workspace activity* stream.
6. **Fast at scale.** Design for 10M+ events/day per project: wide flat table, LowCardinality, bloom-filter skip
   indexes, materialized rollups for dashboards, cursor pagination, no `FINAL` on hot paths.

## 2. Architecture

```
apps/www      Landing site and public documentation (TanStack Start)                               :4620
apps/app      TanStack Start (React 19, TanStack Router/Query/Table/Virtual/Form), shadcn design system  :4600
apps/server   Hono on Node: better-auth, internal /api, public /v1 ingest+read, OpenAPI (+Scalar docs) :4601
apps/worker   BullMQ workers (Dragonfly): retention purge (hourly + on-demand), receipt expiry (minute)
packages/contracts   zod schemas + route table shared by server and app (source of truth for the API)
packages/database    Prisma 7 + @prisma/adapter-pg (Postgres): auth tables, orgs, projects, keys, views
packages/clickhouse  @clickhouse/client wrapper, SQL migrations, query builder, query-language parser
packages/auth        better-auth server/client config (email OTP, organization plugin)
packages/email       react-email templates (OTP sign-in, invitation) + SMTP sender (Mailpit locally)
packages/ui          shadcn design system (UI SDK primitives), tokens, charts, shared components
packages/sdk         `@logbird/sdk` TypeScript client: batching, retries, idempotent ids, flush on exit
packages/integrations/outbox  `@logbird/outbox`: PostgreSQL transactional outbox for producers, delivery health, recovery
packages/investigation  `@logbird/investigation`: record reconstruction, cause chains and recovery plans from captured events
packages/embed       `@logbird/embed`: history views for other products, read with short-lived viewer tokens
packages/cli         `logbird` command: plans an application's setup, compares the writes in its code with a baseline, and checks,
                     backs up and rehearses upgrades of an installation (docs/operator-commands.md)
packages/integrations/agents  `@logbird/agents`: capture for AI agent runs, their summary, links to observability tools
packages/integrations/mcp     `@logbird/mcp`: read-only MCP server (stdio) over one read scope
packages/editor-extension  `logbird-coverage` VS Code extension: shows what the CLI's coverage reports. Private, built as a local VSIX
packages/pilots      `@logbird/pilots`: six fictional customer histories for tests and demos. Private
sdks/                .NET, Python, Go, PHP and Java SDKs. What each one does and whether it is published: docs/sdk-compatibility.md
packages/evidence    Standalone offline verifier for signed export manifests (one dependency-free file)
packages/seed        Fictional hospitality data generator that sends through the public ingest API
```

Development dependencies and production deployment are documented in [self-hosting.md](self-hosting.md). Configuration comes from environment variables; see the root .env.example.

**Architecture decisions** that shape self-hosting, releases and hosting are recorded in [decisions.md](decisions.md). As of
2026-11-08: the public origin proxies the read-only `/docs` and `/openapi.json` reference (and no other new server
path); role images are published as `ghcr.io/joodlab/logbird-<role>` by the tag-driven release workflow; the
hosted instance's transactional email will use Postmark SMTP with required STARTTLS (self-hosters
choose their own SMTP provider).

The hosted instance is planned on Coolify behind Cloudflare at `logbird.joodlab.com` after the repository is open-sourced. Provisioning and deployment remain separate steps.

Ingestion path (v0): `POST /v1/events` → validate/normalize → ClickHouse `INSERT` with
`async_insert=1, wait_for_async_insert=1` (ack only after ClickHouse has the rows) → 202. A batch is
inserted in one statement, or in consecutive statements of at most 64 MiB each (the async-insert pin); a
parse failure adds bounded isolation statements. A Postgres/queue buffer can be added later behind the same API.

Ingestion reserves immutable ids in Postgres before ClickHouse writes. Confirmed
receipts form a ten-minute cache; older ids use the additive `event_ids` MergeTree
index, fetching full payload only for hits. Sorted bulk claims arbitrate across
API processes without a transaction spanning ClickHouse I/O. A 60-second lease
and bounded async flush permit exclusive per-project recovery of ambiguous writes.
Recovery checks raw evidence, repairs partial destinations, confirms stored rows
or readies absent writes for an exact retry with the original receipt clock. Ready
claims expire under exclusive recovery after the ten-minute grace period; ordinary
retention never releases unresolved claims. `503 ingest_pending` includes settled
202 response fields plus pending `indices`/`eventIds` and a lease-aware Retry-After.
Rollup-backed console reads (entities, overview, suggestions; fields is also guarded)
read a monotonic project maintenance generation and fence before and after ClickHouse.
Maintenance increments the generation in the same short transaction that persists its
running fence, before any destructive statement. Changed generations or an unfinished
fence discard the response with `503 retention_unavailable` and Retry-After, including
repairs that finish during a read. Readers hold neither a project lock nor a Postgres
connection across ClickHouse I/O. Raw-event reads retain the existing **not a snapshot**
semantics: concurrent ingest/retention can change results, and rebuilds do not empty raw events.

The SDK declares `Logbird-Retry: subset` and retries the identical body unless complete 503 details settle events,
then resends only unsettled events with byte-identical JSON. Clients without that header receive terminal 202
rejections for limit-unchecked rows once no other rows need a retry. See [ingest-identity.md](ingest-identity.md) for
migration, failure classification, permissions, cleanup and proof limits.

**Producer outbox and capture health.** `@logbird/outbox` moves the guarantee of principle 2 back to the producer's
commit. An event is stored in the producer's own PostgreSQL transaction as the exact JSON text to send, with its id. A
drain leases due rows, sends them once per attempt and settles each row only from an answer that names it: `ids` →
delivered, `rejected` → rejected (except `unverified_after_parse_failure`), anything else stays pending and is sent again
with the same bytes. It never drops an event for a whole-request failure, whatever the status. Rejected rows stay until
someone corrects them under a new id, requeues or dismisses them.

`captureHealthSchema` (`packages/contracts/src/capture-health.ts`, `logbird.capture-health.v1`) is the report other parts
consume. Its status is `ok`, `warning`, `critical` or `no_data`, with reasons `events_rejected`, `delivery_refused`,
`drain_stalled` and `backlog_delayed`. It describes committed outbox rows only: it cannot see an action that was never
recorded or an event deleted from Logbird later. A consumer treats a missing or old report as unknown.

## 3. Recommended event envelope

Supplied `occurredAt` should be ISO-8601 or epoch milliseconds between receive time minus 3650 days
and plus 24 hours. Because only `action` is required, an unusable value (unparseable, out of window, or epoch seconds
— numeric magnitudes below 1e11) never drops the event: it is stored at receive time, the original is kept in
`attributes['logbird.occurredAt.rejected']`, and the ingest response reports it in `warnings[]` (additive field).
Omitted values use receive time.

Public ingest warns with `outside_retention` when the resolved event time precedes the project's retention cutoff at
acceptance. On retry the stored event time is compared with the current cutoff. A source beginning with `logbird-`
gets `reserved_source` because it does not count toward integration setup. Only `logbird-sample` is excluded
from the first-event step. Both warnings leave the event intact and are returned
only for settled events, including settled siblings in a partial response. Internal test and sample events are exempt.

```jsonc
{
  "id": "01J…",                     // stable event id; retries resend identical content. Generated when absent.
  "action": "hotel.policy.updated", // REQUIRED. dot-namespaced: <entity>.<sub>.<verb>
  "occurredAt": "2026-11-04T14:32:10.123Z",
  "environment": "production",
  "outcome": "success",             // success | failure | denied | partial | unknown
  "severity": "info",               // info | notice | warning | critical
  "description": "Lina changed the cancellation policy of Hotel Sunrise",
  "actor":        { "type": "user", "id": "usr_42", "name": "Lina Haddad", "email": "lina@example.com" },
  "impersonator": { "id": "usr_1", "name": "Lina (support)" },
  "executor":     { "type": "worker", "id": "crm-worker", "name": "CRM worker", "jobId": "456", "attempt": 2 },
  "tenant":       { "id": "biz_7", "name": "Azure Hotels" },
  "source": "channel-manager",           // external system that supplied the change, if any
  "targets": [ { "type": "hotel", "id": "hotel_123", "name": "Hotel Sunrise" },
               { "type": "website", "id": "web_a", "name": "azurehotels.com" } ],
  "changes": [ { "field": "cancellationHours", "before": 24, "after": 48 } ],
  "context": { "operationId": "op_101", "parentEventId": "evt_…", "requestId": "req_abc",
               "traceId": "4bf92f…", "ip": "203.0.113.9", "userAgent": "Mozilla/5.0…" },
  "metadata": { "anything": { "you": "want" } },
  "schemaVersion": "1"
}
```

Sources beginning with `logbird-` are reserved for events Logbird itself generates: `logbird-sample` (sample data) and `logbird-test` (the console's "Send a test event"). An integration that sends one is stored and searchable like any other event, but it does not count toward the integration setup steps (events flowing, envelope, operation ids; `isLogbirdGeneratedSource` in `packages/contracts`). `logbird-sample` is also left out of the first-event step, and replacing or removing sample data deletes every row tagged `logbird-sample`, including rows a client sent with that tag.

**AI agent runs.** `@logbird/agents` records a run as ordinary events with `agent.*` actions and
`metadata.agent.schema: "logbird.agent.v1"`. The actor is the person who asked, or who decided an approval; the executor
is the agent, with `jobId` as the tool call and `attempt` as the try. A request or a start has outcome `unknown`, because a
missing outcome is stored as `success`. A successful attempt never implies an approval or a commit: `metadata.commit` with
`state: "committed"` needs the system that confirmed it and the time. Prompts, reasoning and tool input or output have no field.
Links to other tools read `context.traceId`, `metadata.error.eventId` and `metadata.deployment.{commit,release}`.

`@logbird/mcp` reads through viewer tokens it mints for exactly its configured scope (§5.2), so it adds no server route or
permission. Its answers cite event ids and list what the events do not establish.

Semantics worth documenting to users:
- **id is immutable within a project**, regardless of `occurredAt`. Exact retries
  appear in `ids` as accepted, without another raw insert or rollup increment.
  Conflicting canonical full input or resolved timestamp is reported in `rejected`
  with `code: duplicate_id_conflict` and reason `duplicate_id_conflict: id conflicts with different content in this request or stored history. Send corrections with a new id and context.parentEventId.` followed by difference details; the original is kept. Recursively
  reordered object keys are equivalent; array order and all string contents matter,
  including values beyond indexing caps. SDK headers do not participate. Omitted
  or invalid `occurredAt` uses the first receipt clock. Identity digests are versioned.
  Corrections need a fresh id and may link through `context.parentEventId`.
  Unconfirmed competing claims return `503 ingest_pending` with a lease-aware
  Retry-After. Details include the settled 202 response fields plus `indices` and
  `eventIds`; every index outside `indices` is settled. Healthy siblings commit first. Identity lookup
  failures return retryable `503 ingest_unavailable`. Before the ClickHouse insert, a receipt conflict or
  a database infrastructure failure (connection loss, timeouts, pool exhaustion, lock timeouts) releases
  the request's claims and returns `503 ingest_unavailable` with `Retry-After: 1`; other errors surface
  as server errors. After an acknowledged insert, a receipt confirmation failure keeps the claims and
  returns `503 ingest_pending` with the unresolved indices. Expired leases reconcile under
  the exclusive project lock after draining the async queue. Ordinary retention
  never releases unresolved receipts. After confirmed retention deletion and cleanup,
  an id may be used again. Unsafe ids (NUL, lone surrogates or >256 trimmed UTF-16 units)
  are per-event `invalid_event_id` rejections, so healthy siblings can proceed.
- A storage parser rejection proven to precede writes is isolated per event using
  the native body row number, with sibling-inference bisection as a fallback.
  Every named row is checked alone as a canary. Only a pre-write
  parse failure permits its rejection; if it writes, the server logs
  `ingest.parse_row_number_mismatch` and bisects the rest of that attempt.
  After a failed canary, the server inserts the parse-proven prefix through the normal insert path,
  rejects the named row and continues with the suffix. Canary and prefix writes count
  against the same statement, byte, clock and lease limits (about three statements per bad row).
  Healthy siblings return in `ids`; individually proven offending indices appear
  in `rejected` with `code: invalid_event`, including a 202 with `accepted: 0` when
  all events fail. A 64-extra-statement cap, a four-original-body UTF-8 byte budget
  for additional statements, a ten-second wall clock and the original lease bound
  isolation. The clock is a scheduling budget: no statement starts after it, but one already in flight
  finishes within its own execution limits and the lease, with its claims kept. Rows are serialized once; subset statements join cached lines. Consecutive chunks
  fit the 64 MiB async pin, sharing all limits and a byte budget computed over all rows.
  A single row larger than the pin stays alone and its parse failure remains ambiguous.
  Unchecked, proven-unwritten rows release their claims. Clients declaring exactly
  `Logbird-Retry: subset` receive retryable `503 ingest_pending` with settled 202 fields
  and unresolved `indices`/`eventIds`; unresolved-only Retry-After is one second.
  Without that capability (old SDKs and raw HTTP clients), unchecked rows instead receive
  terminal 202 rejections with distinct code/reason `unverified_after_parse_failure`:
  storage stopped checking after parse failures; resend the event individually if needed.
  They are not proven invalid. Written rows remain accepted, and proven-bad rows use `invalid_event`.
  If other rows still need retry (especially ambiguous writes or held-claim conflicts),
  every client gets 503 and unchecked rows stay unresolved, never rejected inside that 503.
  Identical retries skip confirmed rows; recovery settles pending writes, then the next attempt
  returns terminal 202 for clients without the capability. Ambiguous writes keep their claims and determine lease-aware
  Retry-After; definite non-parse errors return `503 ingest_unavailable` with settled
  siblings and a five-second Retry-After when no claims are held. Retries skip
  confirmed rows. After complete 503 details, the SDK resends only unsettled events,
  mapping response indices back to the original batch. Each event is serialized once
  per send and reused byte-identically, including id and occurredAt. Incomplete or
  malformed details preserve the previous body. About five leading bad rows fit per attempt
  under the byte budget. Capable clients converge through subset retries; SDK attempts that
  settle events and shrink the body do not consume `maxRetries`, bounded by batch length plus retries
  and five minutes per send. After `beforeSend`, missing, blank or non-string ids (numbers included) get a fresh
  uuidv7, as the server would mint, and valid string ids stay unchanged. Exhausted retries or time requeue only unsettled events. Raw clients opting into subset retry must
  omit settled indices and preserve each remaining event's JSON. A proxy stripping `Logbird-Retry`
  causes safe fallback to terminal 202 with unchecked rows rejected; proxies should allow that header.
  After #153 there is no known public input that reaches parse isolation: malformed attribute keys
  are rejected before insert. Isolation is defence in depth for unknown future triggers, tested with
  injected storage faults immediately before real ClickHouse INSERTs, without production hooks.
- **actor = who caused it** (person, API key, scheduler…); **executor = who performed it** (api, worker, job,
  attempt). A worker doing work requested by Lina has `actor=Lina`, `executor=crm-worker`. Scheduled runs use
  `actor.type=system`.
- **operationId** groups a request, the jobs it spawned and every record they changed; **parentEventId** forms
  the causation tree.
- **changes**: only permitted before/after values. Never send secrets; send `{field, before:"[redacted]",
  after:"[redacted]"}` to record that a secret changed. A change can state the `record` (`{type, id, version?}`) it
  belongs to and what its source knows of the `commit` (`{state: committed|rolled_back|unknown, id?}`). Both are
  stored and returned as stated, and omitted when not stated: the server never derives a record from `targets` or a
  commit from `outcome`. An unusable one is left out with a warning, never cut or repaired.

Normalization rules (server):
- Lift recognized fields into columns. Search strings replace lone surrogates with `toWellFormed()` and are trimmed/capped; non-string `before/after` are JSON-stringified.
- On first storage the server can fill `context.client.browser`, `context.client.os` and `context.client.device`
  from `context.userAgent`. It fills each name/version pair only when neither member was supplied. Versions are
  as reported by the user agent. The server omits known frozen OS versions (macOS 10.15.7, Windows NT 10.0,
  and reduced Android 10 with model K). The open device vocabulary includes desktop, mobile, tablet, tv, bot
  and unknown. With a local City or Country MMDB, the server uses a public `context.ip` to fill
  `context.geo.{country,region,city}` only when none of those fields was supplied. Country uses uppercase ISO
  3166-1 alpha-2. The server preserves supplied values, the original payload and retry identity. User-agent
  parsing is bounded to 1024 UTF-16 code units.
- Every other top-level key and everything under `metadata` (and unknown keys inside actor/tenant/executor/
  targets/context) is flattened to `attributes` with dot paths (`metadata.plan.tier`), max depth 6, max 256 keys,
  values stringified and capped at 2 KB. Arrays become JSON strings.
- Every stored attribute key must be valid Unicode. Keys beyond the 256-attribute cap are not stored or checked. A lone surrogate in a stored key rejects the event before INSERT as `invalid_event: Attribute keys must be valid Unicode`; valid surrogate pairs remain verbatim. Keys are never repaired, avoiding replacement collisions. Changes values, target arrays and rejected occurredAt search copies also use `toWellFormed()`; raw input and v1 identity are unchanged.
- The original document (≤ 256 KB) is stored in `payload` (ZSTD) with the same values it was sent with, including
  numbers a double cannot hold (64-bit ids, long decimals), which keep their exact digits. An event nested more than
  1,000 levels deep that holds such a number anywhere is rejected on its own (`invalid_event: numbers nested deeper than 1,000
  levels cannot be stored exactly`), never rounded. Formatting is not
  preserved: whitespace, key spacing and number spelling such as `1e3` or `19.90` come back as `1000` and `19.9`.
  Numbers are indexed by their exact decimal text, so `actor.id: 42` is searchable as `actor:42`; a numeric event
  `id` still gets a fresh id and a warning.
- `conformance` = % of {occurredAt, actor.id, actor.type, outcome, targets[≥1], tenant.id, executor.type,
  context.operationId|requestId, description} present.
- Unknown `outcome`/`severity` strings are kept verbatim (accept anything) — UI shows them neutrally.

## 4. ClickHouse schema (`packages/clickhouse/migrations`)

```sql
CREATE TABLE events
(
  project_id        LowCardinality(String),
  event_id          String,
  timestamp         DateTime64(3, 'UTC'),
  received_at       DateTime64(3, 'UTC') DEFAULT now64(3),
  environment       LowCardinality(String) DEFAULT 'production',
  action            LowCardinality(String),
  category          LowCardinality(String) MATERIALIZED splitByChar('.', action)[1],
  outcome           LowCardinality(String) DEFAULT 'success',
  severity          LowCardinality(String) DEFAULT 'info',
  description       String,
  actor_type        LowCardinality(String),
  actor_id          String,
  actor_name        String,
  actor_email       String,
  impersonator_id   String,
  impersonator_name String,
  executor_type     LowCardinality(String),
  executor_id       String,
  executor_name     String,
  job_id            String,
  job_attempt       UInt16,
  tenant_id         String,
  tenant_name       String,
  source            LowCardinality(String),
  target_types      Array(LowCardinality(String)),
  target_ids        Array(String),
  target_names      Array(String),
  changes_fields    Array(String),
  changes_before    Array(String),
  changes_after     Array(String),
  changes_before_kind Array(Enum8('absent' = 1, 'null' = 2, 'string' = 3, 'number' = 4, 'boolean' = 5, 'json' = 6)),
  changes_after_kind  Array(Enum8('absent' = 1, 'null' = 2, 'string' = 3, 'number' = 4, 'boolean' = 5, 'json' = 6)),
  changes_record_type    Array(LowCardinality(String)),
  changes_record_id      Array(String),
  changes_record_version Array(String),
  changes_commit_state   Array(Enum8('unstated' = 0, 'committed' = 1, 'rolled_back' = 2, 'unknown' = 3)),
  changes_commit_id      Array(String),
  operation_id      String,
  parent_event_id   String,
  request_id        String,
  trace_id          String,
  ip                String,
  user_agent        String,
  client_browser    LowCardinality(String),
  client_browser_version String,
  client_os         LowCardinality(String),
  client_os_version String,
  client_device     LowCardinality(String),
  geo_country       LowCardinality(String),
  geo_region        LowCardinality(String),
  geo_city          String,
  attributes        Map(LowCardinality(String), String),
  payload           String CODEC(ZSTD(3)),
  conformance       UInt8,
  schema_version    LowCardinality(String),
  sdk               LowCardinality(String),

  INDEX idx_event_id   event_id        TYPE bloom_filter(0.001) GRANULARITY 1,
  INDEX idx_received_at received_at    TYPE minmax GRANULARITY 1,          -- 010: arrival-time slices (webhooks, alerts, live)
  INDEX idx_actor      actor_id        TYPE bloom_filter(0.01)  GRANULARITY 1,
  INDEX idx_tenant     tenant_id       TYPE bloom_filter(0.01)  GRANULARITY 1,
  INDEX idx_executor   executor_id     TYPE bloom_filter(0.01)  GRANULARITY 1,
  INDEX idx_targets    target_ids      TYPE bloom_filter(0.01)  GRANULARITY 1,
  INDEX idx_operation  operation_id    TYPE bloom_filter(0.01)  GRANULARITY 1,
  INDEX idx_parent     parent_event_id TYPE bloom_filter(0.01)  GRANULARITY 1,
  INDEX idx_request    request_id      TYPE bloom_filter(0.01)  GRANULARITY 1,
  INDEX idx_attr_keys  mapKeys(attributes)   TYPE bloom_filter(0.01) GRANULARITY 1,
  INDEX idx_attr_vals  mapValues(attributes) TYPE bloom_filter(0.01) GRANULARITY 1,
  INDEX idx_text       lower(concat(description, ' ', actor_name, ' ', tenant_name, ' ', arrayStringConcat(target_names, ' ')))
                       TYPE tokenbf_v1(32768, 3, 0) GRANULARITY 1
)
ENGINE = ReplacingMergeTree(received_at)
PARTITION BY toYYYYMM(timestamp)
ORDER BY (project_id, timestamp, event_id)
TTL toDateTime(least(received_at + INTERVAL 3650 DAY, toDateTime64('2106-02-07 06:28:15', 3, 'UTC'))) DELETE   -- hard cap; per-project retention is enforced by the worker
SETTINGS index_granularity = 8192;
```

The two change kind arrays share the order and 256-entry cap of `changes_fields`,
`changes_before` and `changes_after`. An empty kind array means unknown. Earlier writers
leave both empty. If the stored payload and indexed values disagree on the kind, the
affected kind array stays empty.
The five record and commit arrays are all empty when no change of the event states either. Otherwise each has one entry
per indexed change, empty (or `unstated`) where that change states nothing. They are read with the event and are not
query fields or SQL mode columns.
The additive migration leaves the text columns, original payload and existing parts in place.
Event enrichment columns also use a metadata-only migration. Older rows have empty defaults.

Rollups (materialized views, populated on insert):
- `events_by_minute` (SummingMergeTree): `project_id, environment, bucket DateTime('UTC') = toStartOfMinute,
  action, outcome, actor_type, executor_type, events UInt64` → overview charts, KPIs, facets on low-card fields.
- `entities` (AggregatingMergeTree, ORDER BY (project_id, kind, entity_id)): kind ∈ actor|tenant|executor|target
  with `anyLast(type)`, `anyLast(name)`, `min(first_seen)`, `max(last_seen)`, `sum(events)` (SimpleAggregateFunction).
  Targets use ARRAY JOIN with entity_id = `type:id`. Powers pickers, fuzzy lookup (ngramSearchCaseInsensitive /
  positionCaseInsensitive on id+name), entity directory pages.
- `attribute_keys` (AggregatingMergeTree): `project_id, key, count, max(last_seen), groupUniqArray(5)(value)`
  → Fields page and query autocomplete.

Retention: `apps/worker` runs hourly and immediately after retention decreases. Each run is logged
(`RetentionRun` in Postgres) and shown in Settings. Project deletion purges all of its rows.

Retention skips mutations and exclusive locking when no expired row exists, recording a completed zero-deletion run.
Retention increases do not trigger a purge.

**Hourly runs never hold the project lock across a ClickHouse mutation** (#268). A lightweight DELETE becomes a
mutation that ClickHouse applies to every active part of the table, so on a large table it takes tens of seconds; the
hourly run therefore creates its DELETEs without waiting for them, between two short exclusive fences:
1. *Fence A* proves no insert of the project can still land (no unresolved claim, or the newest is past its lease, the
   async-insert flush bound and a 30-second clock-skew allowance, then the async queue is flushed; otherwise the run
   waits for the next hour) and records F_A from the database clock, the clock ingest stamps `received_at` with. The
   run deletes exactly the rows with `timestamp` before the cutoff (floored to the minute) and `received_at <= F_A`;
   rows received later survive it and the next run deletes them.
2. *Between the fences*, without a lock, it recomputes the entity and attribute-key rows the deleted rows contributed
   to, from the surviving rows received by F_A, into a ClickHouse session temporary table. The run is `staging`.
3. *Fence B* cancels the run (`canceled`, nothing deleted) if the retention period changed or a recovered write with
   its original receive clock landed since fence A, sets the destructive fence and a new maintenance generation, then
   creates the five DELETE mutations without waiting and inserts the staged rows plus the contribution of rows
   received in (F_A, F_B]. Minute buckets before the cutoff held only deleted rows (plus that delta), so they are
   deleted rather than recomputed. Ingest and rollup reads wait for this fence only; it takes milliseconds.
4. The run is `materializing` until ClickHouse finishes the DELETEs. Every Logbird ClickHouse client sets
   `apply_mutations_on_fly = 1`, so readers already see the DELETEs applied and never see old and replacement rollup
   rows together; a mutation applies only to parts that existed when it was created, so the replacement rows and every
   later insert survive it. Exports stay refused ("Retention is finishing…", Retry-After 60) until the
   destructive-maintenance reconciler sees no pending mutation, verifies with plain reads (pending mutations not
   applied) that the deleted rows are gone, purges their receipts and marks the run `completed`. DELETEs still pending
   after 15 minutes mark the run `failed` with ClickHouse's reason; ingest and reads are unaffected, and the run
   completes by itself if they finish later. While a project has pending DELETEs, its hourly run waits.

Pending mutations on `events` add to every on-the-fly read of it (about 5-7 ms each per query, measured), so the sweep
creates no more DELETEs while 20 or more are pending on that table (waiting up to 2 minutes per project, otherwise the
next hour). Every mutation Logbird creates resolves `now()` and subqueries to literals
(`mutations_execute_nondeterministic_on_initiator`, `mutations_execute_subqueries_on_initiator`), so it can always be
applied on the fly. A pending mutation created outside Logbird that cannot be (its condition calls `now()`, `rand()` or
a subquery) makes on-the-fly reads of its table fail: console and API reads then answer `503 store_maintenance_blocking`
with Retry-After 30 and never fall back to plain reads. Ingest's identity lookups read plain (a pending Logbird DELETE
hides only rows past retention, so a retry of one is a duplicate as before), so ingest never depends on the setting;
`/readyz` does not read events.

Server-wide ClickHouse memory pressure, including overcommit kills, returns `503 store_overloaded` with Retry-After 30
on console and API reads, including exports. A query exceeding its own memory limit returns `422 invalid_query` with reason `limit`.

`staging`, `materializing` and `canceled` never refuse ingest or reads. A failure after the DELETEs exist marks the run
`failed` and records a failed ingest repair, which fences rollup reads until the next run rebuilds the rollups.

Lowering retention, repairs and interrupted runs keep the synchronous purge under the exclusive lock: it deletes minute
buckets up to the cutoff minute and recomputes that partial minute exactly from survivors. Only entities and attribute
keys present in expired rows are recomputed, preserving exact counts and extrema without rebuilding unaffected
histories.
The hard TTL uses receipt time plus 3650 days; event-time policy remains enforced by the retention worker.
The migration changes TTL metadata without materializing it or removing existing rows.

TTL arithmetic stays in DateTime64 until the final cast and clamps to the DateTime ceiling in 2106, avoiding UInt32 overflow.

Failed/abandoned runs use a full aggregate rebuild on retry, including when their raw deletion already
finished. This repair path is the exception to the no-op optimization.

Runs heartbeat every 30 seconds with a ten-minute lease (legacy null heartbeats use startedAt).
Recovery under the project ingestion lock marks expired running runs failed with error `abandoned`.
Requests recover lazily and enqueue a retry; worker startup revisits running projects and the hourly
sweep retries all projects, continuing past individual failures. Live running runs return 503 retention_unavailable with Retry-After: 1 for project data reads
and project setup, including retention status while its project read fence is active. Readiness checks are short non-transactional
statements, and no read holds a project lock or a Postgres connection during ClickHouse I/O.
Raw-event reads are not snapshots and may overlap a purge. Exports instead use the [receive-time membership fence](exports.md), refuse unfinished destructive maintenance at admission, and fail an overlapped purge as `membership_changed`. Rollup-backed reads compare
maintenance generation and fence before/after querying; an overlapping rebuild returns 503 even if completed.
Writers use session advisory locks held on a separate pool (16 connections per process), never a transaction:
ingest (including Logbird's own audit writes) takes a **shared** data lock, so concurrent ingests for one project
coexist; maintenance (retention, sample replacement/removal, deletion, policy changes) takes it **exclusive** (the hourly
retention run only for its two fences, never across a ClickHouse mutation). A
second "gate" lock gives maintenance writer preference: while maintenance waits or runs, new ingests cannot pass the
gate, so a steady ingest stream cannot starve it, and in-flight ingests (tens of ms) drain first. Every acquisition is
a non-blocking try with a bounded retry (default 3 s); on timeout the caller gets HTTP 503 project_busy with
Retry-After: 1 (the SDK retries), and no Prisma connection ever waits behind a purge.
The lock statements also have a one-second lock timeout and two-second statement/connection budgets.
No Postgres transaction spans ClickHouse work. Prisma uses its own independent pool; connection_limit
in DATABASE_URL sets that pool size (default 10). Callbacks are exclusive sections, not transactions.
Sample removal persists the same ingest-repair fence and generation before rebuilding rollups.
Once rebuilt, rollups reflect surviving rows exactly because concurrent writers never enter the exclusive section.
Failed ordinary retention runs allow reads and ingestion; aggregates may be incomplete until a successful retry.
Failed ingest-repair runs keep project reads fenced while healthy ingestion can continue. The queued retention
job owns their retry; matching ingest requests do not repeat the failed rebuild and poll with Retry-After: 60.
`/readyz` checks Postgres, ClickHouse and Redis in parallel with a two-second timeout per service. It reports
`checks.postgres`, `checks.clickhouse` and `checks.redis`. A failed check returns `503 degraded`. The same checks appear
at the top level of `/health`.
`/readyz` reports `maintenance.failedIngestRepairs.fencedProjects` (a count only, cached for 30 seconds) as
non-failing details.
With `METRICS_PORT` set, the server also serves request counts and durations at `GET /metrics` on that separate port,
without authentication and on `127.0.0.1` unless `METRICS_HOST` says otherwise. It isn't part of the API or its OpenAPI
document. Labels are the method, the route template and the status only (see [alerts](alerts-status.md)).
The retention status endpoint exposes ordinary retention failures once the project read fence allows access.
Recovery never restores expired events. Workspace setup reports `retentionBusy: true` per affected
project instead of failing the workspace; its progress is a placeholder (0, nextStep null,
firstEventAt null), not measured emptiness.

Event search, facets and export (on `/v1` and in the console) resolve their time range once (`[from, to)` on
`timestamp`; `from` defaults to `to` minus 24 hours and `to` to the server clock), bind it as UTC instants, and state
it: search and facets return `range: { from, to }`, an export that streams rows sets `X-Logbird-Range-From` and
`X-Logbird-Range-To`. The rows, the count and the stated range use the same bounds. Other console reads (overview,
histogram, fields, entity profiles) apply the same default but do not state it; live events read by receipt time.

Hot-path rules: always filter `project_id` + time range first; never `FINAL` on search; dedupe in the result
set by `event_id` when needed; cursor = `(timestamp, event_id)` keyset; `total` via a distinct
count capped at 10,001 with a one-second budget that runs after the row query (a page can take up to one second
longer than its rows). Rows never fail
because of the count: when the count is capped, times out or fails, `totalExact: false` marks `total` as a lower
bound (at least the rows returned, plus one when there is a next page) and the console shows "≥ N" or "10,000+".
A page waits at most one second for its count, whatever the HTTP request is doing. Server-side cleanup differs: the
writable client's count stops at its one-second `max_execution_time`; a restricted SQL count is cancelled when
ClickHouse notices the closed connection, which is cooperative, and is otherwise bounded by the restricted profile's
10 seconds (measured locally: a deliberately sleeping restricted count finished after 3 s while the page had returned at
1.0 s).

## 5. Server API

Ingest bodies may be one event, `{ "events": [...] }`, or a bare JSON array of 1-1000 events.
SDK partial rejections invoke `onDrop` for rejected indices and `onError` with reasons. Permanent HTTP
errors (except 429) drop the batch and report; transient failures retain it for retry.


The **route table and every request/response schema live in `packages/contracts`** — implement them exactly.
- Internal API (`/api/*`, better-auth session cookie, org membership enforced, project must belong to the
  active org). Public API (`/v1/*`, project-bound API keys: `lb_ingest_<random>` may only ingest, `lb_read_<random>`
  may only read). Keys are stored as SHA-256 hash + display prefix; full secret shown once. Read keys may carry a
  fixed scope (`scoped-read`), and read keys mint short-lived viewer tokens; see §5.2.
- Errors: `{ error: { code, message, details? } }` with proper HTTP status.
- `GET /openapi.json` (hono-openapi) + Scalar reference at `/docs`. Both are read-only, unauthenticated and proxied
  by the console on the public origin ([architecture decision](decisions.md)).
- Size limits on ingest: 1000 events or 5 MB per request.
- Public fixed-window limits are shared in Redis across replicas: 3000 ingest requests/minute
  and 1200 read requests/minute per project (all keys of the same kind share a bucket).
  Configure `INGEST_RATE_LIMIT_PER_MINUTE` and `READ_RATE_LIMIT_PER_MINUTE`.
  Authenticated responses include `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`
  (seconds until reset). A 429 uses the normal error envelope and `Retry-After` in seconds.
  `PUBLIC_RATE_LIMIT_PER_MINUTE` (600) counts only failed authentication attempts per peer.
  Exhausted peers with malformed/wrong-kind credentials are rejected before lookup; well-formed
  credentials still undergo lookup so valid keys remain usable behind shared NAT. Unknown/revoked
  well-formed keys therefore still incur lookup. Public limits fail open on Redis errors and log
  `rate_limit.storage_error`; auth limits remain fail closed.
- Dev: the app's Nitro handler (`apps/app/server/proxy.ts`, the same one production uses; there is no Vite proxy)
  forwards `/api`, `/v1`, the health checks and the read-only reference to `http://127.0.0.1:4601`, so cookies are
  same-origin. better-auth `baseURL` = app origin (`http://localhost:4600`), `trustedOrigins` includes it.

`GET /api/projects/:projectId/retention?preview=30` returns retentionDays,
oldestEventAt (null for an empty project), nextPurgeAt (next registered scheduler
occurrence, null when unregistered), and lastRun for kind=retention only (startedAt, finishedAt, status,
cutoff, deletedEvents, error). Status uses the worker values running/completed/failed.
`purgePaused` is true while a `retention_pause` stops Logbird's retention runs. `storageLimitDays` (3650) and
`storageExpiryFrom` (when the oldest arrival reaches it) state ClickHouse's TTL, which no safeguard extends.
previewDeletedEvents counts stored rows older than the candidate cutoff, or is null
when preview is omitted. This is an approximate logical event count because storage
is at least once; this endpoint never deletes data. Preview accepts integer days 1-3650.

Live polling `/live?since=<ISO>` uses arrival time received_at inclusively, orders
newest arrivals first, and dedupes IDs within the response. Clients overlap polls
and dedupe IDs across responses. To continue a full page, pass its last arrival time and ID as
`beforeReceivedAt` and `beforeId` together. This exclusive cursor also covers bursts in the same millisecond.
Event timestamp and receivedAt remain unchanged.
Histograms zero-fill UTC buckets overlapping the half-open requested range; missing
outcome counts are zero. Requests exceeding 10000 buckets are rejected. Without an explicit
`interval` the server picks the smallest step of the ladder 1m, 5m, 10m, 15m, 30m, 1h, 3h, 6h,
12h, 1d that keeps the range at ≤ 120 buckets (whole days beyond that); buckets are aligned to
UTC multiples of their size, so ≥ 1h buckets start on whole hours (24h → 15m, 7d → 3h, 30d → 6h).

`GET /api/projects/:projectId/entities?kind=…&sort=events|lastSeen|name` lists a directory.
Optional `id` narrows the result to an exact directory id, including a record with an empty type such as `:7`.
It combines with `type` and `q`. Project list, detail, create and update responses include the ISO `updatedAt`
timestamp so the console can show the most recent project name during a rename.
`events` (default) is most active first, ties broken by most recently seen; `lastSeen` is most
recent first; `name` is A→Z (unnamed entities by id). With `q`, entities whose id or name contains
it or resembles it are listed best match first: the id exactly as typed, the same id in another
case, id prefix, name prefix, substring, then
fuzzy (a record's bare id, `article_27_2` for `article:article_27_2`, counts as its id), and the
sort orders each group, so an exact id always leads whatever the limit. One or two characters
match only ids and names that start with them. `nextCursor` is an opaque
keyset cursor bound to its sort (and, for a search, to the match rank).

`GET /api/projects/:projectId/entities/:kind/:entityId/metadata` returns `kind`, `id`, `type` and `name` for an
exact entity under the same session and project access rules as the profile. For targets, pass the composite
entity ID and the original `targetType` to disambiguate pairs that share a key. An unknown entity returns 404.
The console uses this lookup to name saved-view labels without running profile summaries.

Session-authenticated `GET /api/projects/:projectId/setup` reports the computed integration checklist;
`GET /api/workspace/setup` summarizes active-workspace projects and resumable onboarding.
Postgres facts are fresh; ClickHouse facts may be cached for 30 seconds after a real first event.
`POST /api/projects/:projectId/sample-data` replaces 2000 fictional events over seven days;
`DELETE` removes them. The reserved source `logbird-sample` never counts toward setup.
Replacement is limited to projects with at most 100000 stored rows. Sample mutations hold the
project ingestion lock and synchronously rebuild project rollups from surviving events.

`POST /api/projects/:projectId/keys/:keyId/roll` (owners/admins) rotates a key: it creates a replacement with the same
name and kind under the project lock, returns its secret once (`CreateApiKeyResponse`, 201) and links it with
`replacesKeyId`. The old key **keeps working until it is revoked** with the normal `DELETE …/keys/:keyId`, so the new
secret can be deployed first; rolling a revoked key returns 409 `key_revoked`. It is audited as `api_key.created` with
`reason: rotation` and the replaced key as an extra target. Public API requests sample the caller's `User-Agent`
(≤ 256 chars) into `lastUsedUserAgent` together with `lastUsedAt` (at most once a minute per key), so the keys list can
say which client last used a key before it is revoked.

`DELETE /api/projects/:projectId` runs under the exclusive project lock (ingest waits on its shared lock) and first
proves that nothing can land in ClickHouse after the purge:
1. **Maintenance writes.** Every maintenance statement for a project (rollup rebuilds, index repair, retention and
   sample purges, ingest recovery including `scripts/reconcile-ingest.ts`) carries
   `query_id = logbird-maint:<base64url(projectId)>:<suffix>`, because ClickHouse keeps executing a statement after its
   HTTP call fails. The tag is applied inside the shared helpers (`purgeProject`, `rebuildProjectRollups`,
   `repairEventIndex`, recovery and read-model rebuild), so every caller inherits it; the encoded id never contains
   `:`, so one project's prefix never matches another's. Deletion stops every such statement still in
   `system.processes` with `KILL QUERY … SYNC` and checks none is left; otherwise it answers 503 `maintenance_pending`
   with `Retry-After: 10` and deletes nothing. **Single node only:** `system.processes` and `KILL QUERY` see the node
   the server talks to, so a multi-replica ClickHouse (a cluster, or replicas behind a load balancer) is not covered;
   the supported self-host topology is one node.
2. **Ingest writes** (ingest, test events, sample data) hold a claimed receipt. While the newest unresolved claim is
   younger than its lease + async-flush bound (70 s) the delete answers 503 `ingest_pending` with `Retry-After` and
   deletes nothing; once it is older, a `SYSTEM FLUSH ASYNC INSERT QUEUE` settles any queued insert (a failed flush
   aborts the delete).

Then it purges. Only the ClickHouse mutations are conditional: once in-flight writes are settled as above (or, for
callers that do not settle, when no unresolved claim exists) and no project-scoped ClickHouse table (discovered from
`system.columns`: events, rollups, event ids) holds a row for the project, they are skipped and an empty project
deletes in well under a second. Every non-ClickHouse cleanup step runs on both paths — in particular the project's
PostgreSQL ingest receipts are always removed, so none can outlive the project and fail recovery. Operator tools that
write ClickHouse directly (the seed CLI's `--sink direct`, benchmarks, migrations) are outside this guarantee, as
documented for the ingest-identity fence.

**Workspace export** ([details](workspace-export.md), #50). `GET /api/workspace/export` streams one ZIP to an owner: settings, members,
saved views, workspace activity and every project's events as `jsonl-evidence`. Each events file is an ordinary project export, with
the same admission, approval rule, receive-time fence and audit record. Access is checked again while it streams. Nothing is
stored on the server.

**Workspace and account deletion** ([details](account-and-workspace-deletion.md), #354, #373).
`POST /api/workspace/deletion` `{ confirm: slug }` (owner) answers 202 and retries when sent again; `GET` returns the
status, with `?id=` also for the requester after completion. Any active safeguard answers 409 `project_held` before
anything changes. The request closes the workspace: keys revoked, exports invalidated, project and workspace routes answer
409 `workspace_deleting`, and Postgres triggers (SQLSTATE `LB424`) refuse new projects, keys, safeguards, members and
invitations. A runner in every API replica then deletes each project as above, purges `ws:<organizationId>` the same way,
and only after proving it empty deletes the organization in the transaction that records `completed`. The
`WorkspaceDeletion` row holds the lease and the attempts, so another replica can continue after a crash.
`GET /api/account/deletion` lists the workspaces that block it, `POST /api/account/deletion/code` emails a code, and
`POST /api/account/deletion` `{ confirm: email, code }` deletes the account, or answers 409 `last_workspace_owner`.
better-auth's workspace creation runs in one transaction (`packages/auth/src/server.ts`): the owner's foreign key takes the
user row the deletion locks, so one of the two waits for the other and no workspace is left without an owner.

`GET /api/onboarding/workspace-name` (session, self) returns `{ name }`: a workspace name derived from the registrable
domain of the signed-in user's email (`lina@eu.acme.co.uk` → "Acme"), or `null` for personal mailbox providers and for
domains where a member or a pending invitation already exists (teammates should join that workspace instead). It
reveals no workspace names or ids.

When onboarding is done, `GET /api/workspace/setup` returns as `onboarding.projectId` the most active project: most
events in the last 24 hours, then the most recent event, then the oldest project.

`GET /api/invitations/:invitationId` is public (the id is the secret sent only to the invited address) and returns an
`InvitationPreview` for the accept page: invited email, role, workspace, inviter name, `expiresAt` and a derived
`state` (pending / accepted / rejected / canceled / expired). Accepting still goes through better-auth with a session
whose email matches the invitation.

### 5.2 Scoped read access (#138) and facets (#140)

Full guide: [scoped read access](scoped-read-access.md); token format and secret derivation: [security](security.md).

- **Kinds:** `ingest`, `read`, `scoped-read`. A `scoped-read` key is stored as a read key with a `scope`
  `{tenantId, target?: {type, id}, actionPrefixes?, mask?}`; `embedOrigins` and `expiresAt` are optional. All are
  fixed at creation. Rolling copies scope and origins and keeps the absolute expiry unless the roll body passes a new
  `expiresAt`; rolling an expired key without one answers 409 `key_expired`. Expired keys authenticate like revoked
  ones (401). Keys with a scope or expiry have 48-character secrets (earlier releases accept only 32, so they fail closed
  after a rollback), and the Postgres trigger `ApiKey_roll_fence` refuses a replacement that drops the replaced key's
  scope or expiry (409 `key_restricted`).
- **Enforcement:** `scopePredicate` (`packages/clickhouse/src/scope.ts`) is ANDed outside the compiled `q` in
  `where()`, so search, totals, facets and export pages share it; detail tests it on the canonical stored row, stops
  the parent chain at the first out-of-scope parent and scopes child/operation counts. Event detail also returns
  `childFirstAt` and `childLastAt` from the same scoped aggregation. These exclude self-links and are null without
  other children. Console detail also supplies `childPreview` with the first five distinct direct children across
  operations, oldest first, using only ID, timestamp, action, outcome and description. A leaf needs no preview query.
  The drawer excludes the event itself and searches through the last child millisecond inclusive.
  `childCount` includes a self-link. To list all counted events in that case, include the event's own timestamp
  in the bounds, using it for both endpoints if the bounds are null, then add 1 ms for the exclusive end.
  The target matches type and id
  on the same array position. Scoped reads never use rollups. Search cursors carry a project+scope fingerprint and are
  refused (422 `validation_error`) under any other scope, including unscoped. A scope names **stored** ids (checked on
  columns, never the payload); scope ids must be in stored form (≤ 250 code units, no surrounding whitespace, no
  U+FFFD), so only whitespace-trimmed ids share a scope, as they share every other surface (maintainer decision, #180).
- **Viewer tokens:** `POST /v1/viewer-tokens` (read or scoped-read key; 60–3600 s, default 900) → `lbv1.<payload>.<mac>`,
  HMAC-SHA256 with an HKDF key (`logbird-viewer-token-v1`) from `BETTER_AUTH_SECRET`. A token's scope must be within
  the key's (403 `scope_exceeded`). Verification: MAC, `exp`/`iat` with 30 s skew, and the minting key unrevoked,
  unexpired and still containing the scope (key lookup cached ≤ 30 s per process). Tokens work on GET `/v1/events`,
  `/v1/events/:id`, `/v1/facets`, `/v1/export`, `/v1/project` only.
- **CORS:** those five GET routes answer preflights for any origin without credentials; the response is readable only
  by an origin on the minting key's `embedOrigins` (other browser origins: 403 `origin_not_allowed`); 401s are
  readable by any origin. Keys never get CORS.
- **Masks:** `ip` empties `context.ip`, removes `context.geo`, and refuses location filters and facets.
  `user_agent` empties `context.userAgent`, removes `context.client`, and refuses client filters and facets.
  `actor_email` uses `masked:<hmac>` per project (HKDF info
  `logbird-field-mask-v1`; covers the actor's email, the impersonator's email attribute `impersonator.email` (paths
  below it are removed), and an actor or impersonator name that carries an address). Any mask nulls the detail payload and refuses `jsonl-evidence` (422 `masked_export`); a
  masked scope can't filter or facet on masked columns (422 `invalid_query`, reason `not_allowed`).
- **Limits:** token reads also count per minting key and tenant (`VIEWER_READ_RATE_LIMIT_PER_MINUTE`, 300); minting per
  key (`VIEWER_TOKEN_MINT_RATE_LIMIT_PER_MINUTE`, 600).
- **Export:** `GET /v1/export` reuses the console engine and lifecycle; admission identity `api_key:<id>`; workspace
  records carry the key as actor and `metadata.access {via, apiKeyId, viaToken, tenantId, jti, scope}`.
- **Facets:** `field` is an envelope field or `attr.<path>`; JSON-array attribute values count each element. Optional
  `by` + `byLimit` (1–20, default 5) add the top second-level values per returned value with `groupsOtherCount`; the
  console `/facets` accepts the same parameters. The response always has `by` (null without it).
- **Row policy (phase 2):** with the restricted query user configured, scoped reads (search, detail, facets, export)
  run as `logbird_query` through a tenant-bound handle (`withTenant`) that sends `SQL_logbird_tenant` = the scope's tenant
  itself and refuses a query whose `scope_tenant` names another tenant. The `events` policy is `project_id = getSetting('SQL_logbird_project') AND (getSetting('SQL_logbird_tenant')
  = '' OR tenant_id = getSetting('SQL_logbird_tenant'))`; rollup tables (no tenant column) add
  `getSetting('SQL_logbird_tenant') = ''`, so a tenant-bound session sees none of their rows. The settings profile
  defaults `SQL_logbird_tenant` to '' (not CONST), so unscoped and SQL-mode queries are unchanged. Target and
  action-prefix limits stay in the query builders. Scoped reads then run under the query user's CONST limits (10 s,
  5M rows read, 1 GiB) instead of the export budget; the `total` count keeps its 1 s application deadline (an inexact lower bound past
  it), and a scoped export takes both export admission slots, like SQL mode. The handle is a frozen object
  exposing only `query` (always with the tenant; a different tenant is refused): no command, exec, insert, ping, close or
  disposal reaches the shared client. The restricted client ignores credentials embedded in `CLICKHOUSE_URL`. Detail picks the canonical version of an id project-wide on
  the main client (oldest receipt, then timestamp, then a payload hash) and tests the scope in that same lookup, so an
  out-of-scope id and an unknown id take the same path; only an in-scope version is fetched through the bound handle.

### Webhook endpoint management

`GET/POST /api/projects/:projectId/webhooks`, `GET/PATCH/DELETE .../webhooks/:id`,
and `POST .../webhooks/:id/rotate-secret` manage up to 10 endpoints per project.
Only owners/admins can list, read or manage endpoints: a stored URL can itself be a
credential (Slack- or Zapier-style hook paths). Create
returns `{ endpoint, secret }`, rotate returns `{ secret }`, both once only with
`Cache-Control: no-store`. The secret is encrypted with AES-256-GCM, with an optional
stable `WEBHOOK_SECRET_KEY` or HKDF-SHA256 from `BETTER_AUTH_SECRET`. See
[self-hosting](self-hosting.md#webhook-endpoint-settings) before rotating keys.

Endpoint configuration includes URL, description, enabled state/disabled reason,
Logbird `filterQuery`, optional `{ tenantId?, target?: { type, id }, mask? }` scope, and
`deliveryWindowSeconds`: discovery queues an event for the endpoint only if it arrived no later than this after it occurred
(whole hours, 1 hour to 3,650 days; default 7 days, `DEFAULT_WEBHOOK_DELIVERY_WINDOW_SECONDS`; `null` means no limit).
A change applies to events discovered after the save: deliveries already queued stay queued, and resends and test pings
ignore the window.
Responses add `lateEvents { count, since }` for events that arrived later than the window, in whole arrival hours from `since`: arrivals, including any since removed by retention. The count is approximate: exact in normal operation, but after a storage failure, a retried write or a restore it can be lower or higher; no backfill; not for reconciliation.
PATCH scope replaces the whole scope (`null` clears it); absent fields preserve
stored values. URLs require HTTPS unless `WEBHOOKS_ALLOW_HTTP=true`; every resolved
address must be public unicast. Save-time DNS uses a cancellable c-ares resolver
with a 3-second deadline and separate per-workspace capacity. Invalid destinations
return 400 `webhook_url_not_allowed`. A lookup timeout or exhausted capacity
returns 503 `webhook_lookup_busy` with `Retry-After: 3`. A scope needs a `tenantId`
or a `target` and uses the same [stored-ID rules as scoped reads](security.md#scopes-name-stored-ids).
An invalid legacy scope returns `scopeWarning: webhook_invalid_scope` and blocks discovery and delivery until corrected.
Create and update reject filters on masked fields with HTTP 422 `invalid_query`.
An existing enabled endpoint with an empty filter starts automatically at the delivery migration's UTC start time.
Its first eligible delivery is the first matching event received at or after that millisecond. Events received before it are excluded.
A new endpoint starts at its creation millisecond, inclusive. For endpoints created at or after rollout by the old API,
the worker accepts a never-scanned cursor up to 60 seconds before creation and can deliver matching events received
from that stored cursor, inclusive.

An existing endpoint with a non-empty filter delivers nothing until an owner or admin confirms its filter in the console.
It returns `filterWarning: webhook_filter_review_required` and keeps the rollout cursor while held.
The worker sends one review notice per held endpoint to workspace owners and admins.
An explicit `filterQuery` in PATCH confirms the filter, even when its text stays the same.
`changePairFilter` holds the `filterQuery` text last saved with `change.before` or `change.after` as pairs. Whenever the two
texts differ, those names are attributes, as up to 0.6.1: discovery, the send-time recheck and responses all use
`attr.change.after`, and the stored text stays as it was. This needs no review, and it also covers a filter that an older
server saves during a rollback.
Discovery then starts at rollout and queues each still-stored occurrence that matches the confirmed filter and current scope,
including events received during the hold. Project event retention determines which occurrences remain available.
The 30-day delivery log retention applies to delivery records and attempts, and the regular discovery limits govern catch-up speed.

The worker reads ClickHouse in
`(received_at, event_id)` order through the Logbird query compiler. The scope
applies as an AND. A target must match both the type and ID on the same event
target. The scan window ends at the earlier of:

- The current database time minus the async-insert flush bound and a safety margin (15 seconds total).
- The millisecond before the project's oldest unconfirmed ingest receipt.

With webhook-delivery-aware writers, the worker queues for the receipt gate while writers assign their arrival
clocks and register receipts. Unconfirmed receipts then fence the scan during ClickHouse writes. Stop previous-version
API servers before starting the worker on the first
[webhook delivery upgrade](self-hosting.md#webhook-delivery-on-upgrade). If the roles overlap, a stalled old
identity lookup can leave an accepted, searchable event without a webhook delivery.
Each discovery pass takes up to 32 eligible endpoints
in order of oldest scan attempt, with never-attempted endpoints first and endpoint ID breaking ties. Blocked or failed
attempts also update this order. Only recorded progress updates the cursor and its scan timestamp. Each query examines up to five minutes of
receive time and reads up to 10,000 matching event positions, ordered by receive time and ID. Empty slices advance
the cursor too. The event-time predicate covers the full ingest window of 3650 days before receipt
through 24 hours after receipt. Physical reads can still span historical partitions because ClickHouse
sorts by event time. On very large projects delivery can stall until the arrival-time index is present.
A large historical import (many events arriving with old occurrence times) can also delay deliveries for that project until discovery has worked through it.
Larger pages shorten that delay by requiring fewer ClickHouse queries to drain the import.
The cursor remains in place when a scan exceeds its read budget. Discovery pauses on an untrusted cursor, including a future
position, an early position outside the tolerance or without evidence of progress, an event ID without a recorded scan,
or a position beyond the allowed scan bound.
The API returns `cursorWarning: webhook_cursor_review_required` until [operator reconciliation](self-hosting.md#reconcile-a-webhook-discovery-cursor).
The worker commits at most 100 deliveries with their cursor position in each Postgres transaction. An interrupted page
resumes after the last committed position. Deliveries are unique
by endpoint, event ID, and stored receive time. If retention frees an event ID and it is used again,
the new occurrence gets its own delivery even while the earlier delivery is retained. Disabled endpoints pause scanning and sending. On
re-enable, scanning resumes from the saved cursor. Legacy scopes with
`webhook_invalid_scope` also hold pending deliveries without consuming attempts.
Correcting the scope resumes delivery and starts a fresh retry window for pending
rows with prior attempts. The worker rechecks the current scope and filter before
sending an event. If a stored event no longer matches, the delivery is `skipped`
with `scope_mismatch` and does not count toward endpoint failure. A missing event
finishes with `event_unavailable`.
In webhook filters, `now` in a relative time is each event's arrival time (`received_at`), and `now/d` is the
UTC start of the arrival day. Discovery and the send-time recheck therefore select the same events whenever and
however often they run, including after a partial page or a worker outage. Webhook filter regexes are checked against RE2's
syntax rather than JavaScript's: create and update reject a pattern RE2 rejects with HTTP 422 `invalid_query` and
accept RE2 syntax such as `\Q…\E`. Explorer, search and export filters keep their existing check. When discovery meets a stored filter
that can never run (a compile error, or ClickHouse error 427 `CANNOT_COMPILE_REGEXP`), it holds the endpoint at
its cursor with `filterWarning: webhook_filter_invalid` and sends the filter-review notice. Timeouts, limits and
network errors are retried and never hold a filter. A PATCH with a valid `filterQuery` resumes from the cursor.
The PostgreSQL server clock must not step backwards; run a time service that slews it. After a backward step, an
event admitted behind a committed cursor is stored and searchable but its webhook delivery can be missed until an
operator [rewinds the cursor](self-hosting.md#rewind-a-webhook-cursor-after-a-missed-delivery).
Saved endpoint settings apply to every HTTP attempt that starts after the save, including retries, resends and test pings, except the delivery window, which only discovery reads.
If settings change while the worker prepares a request, it discards the prepared request without counting an attempt.

Each POST body is the public event shape returned in `/v1/events/:id`'s
`event`. It is built from stored event columns, which preserve exact attribute
text such as large numeric identifiers supplied as strings. The body excludes the original document and applies the
[scoped-read field masks](scoped-read-access.md#masks) when configured, including on retry and resend.
When available and permitted, `context.client` includes browser and OS name/version pairs and the device
category, and `context.geo` includes country, region and city. Extra producer fields appear under `attributes`.
The worker signs the exact bytes with the Standard Webhooks headers
`webhook-id`, `webhook-timestamp` (Unix seconds), and `webhook-signature`.
New event deliveries use an opaque `lb1_`-prefixed header ID for the stored occurrence. A reused event ID
gets a distinct header ID, and the original event ID stays in the JSON body. Test pings and deliveries queued
before occurrence IDs use the original header form. A visible ASCII ID without a dot or the `lb1_` prefix is
used directly. Other IDs in that form use `lb1_` followed by unpadded base64url of the UTF-8 ID.
The SDK verifies the signature using the exact header value.

Rotation overlap defaults to 86400 seconds, with integer bounds 0–604800. Up to ten active secrets
can contribute space-separated `v1,<base64>` signatures. A rotation above the limit returns 409
`webhook_secret_overlap_limit`. Wait for an overlap to expire or rotate with zero overlap.
A zero-overlap rotation deletes every earlier secret in the same transaction, so no clock change can make one sign again.
An endpoint with more than ten active secrets from an earlier version returns
`secretOverlapWarning: webhook_secret_overlap_limit` and signs with the ten newest active secrets.
The worker logs the condition once per endpoint.
Receivers use the stable `webhook-id` to deduplicate retries and resends, including when a worker cannot record the outcome of an accepted POST.

Each send resolves the destination again, checks all addresses against the
save-time policy, and pins one validated address for the socket while preserving
the original TLS hostname. Redirects and HTTP upgrades count as failures. Connect and total
deadlines are 5 and 10 seconds. The sender reads up to 64 KiB of the response
and keeps the first 2 KiB of body in the attempt log. It sends
`User-Agent: Logbird-Webhooks/<version>` and no console headers or cookies.

Each endpoint has four concurrent sends by default and a limit of 50 attempts
per second. A separate worker-wide cap defaults to 16 concurrent sends.
2xx succeeds. Network failures and other responses retry with jitter at roughly
5 s, 30 s, 2 min, 10 min, 30 min, 1 h, then every 2–4 h for up to 24 hours.
Internal lookup failures, including deadlines reached before starting an HTTP request, are recorded as
`lookup_failed` and retry within the same window without counting toward endpoint disablement.
Once the window expires, the delivery is marked failed before another attempt can start.
HTTP 410 disables immediately with `gone_410`, even if the description changed during delivery.
Changing the URL or disabling and re-enabling the endpoint invalidates earlier responses,
including when the URL changes back. An endpoint also disables with
`consecutive_failures` after 50 consecutive failed deliveries by default or
24 hours of failures without a success. Auto-disable records `webhook.disabled`
in workspace activity and queues email to owners and admins. Pending disable notices survive delivery-log
pruning and retry until SMTP accepts them or the recipient loses eligibility.

Owners and admins can use `POST .../webhooks/:id/test` to queue a
`logbird.webhook.test` event with its own ID. Use
`GET .../webhooks/:id/deliveries?status=&cursor=` to page delivery statuses
and the five most recent retained attempts per delivery. `attemptCount` counts all attempts,
including those outside the retention window. Use `POST .../webhooks/:id/deliveries/:deliveryId/resend` to give
a completed delivery a new retry window. Both POSTs return 202 and require
an enabled endpoint. Attempt logs include status, attempt number, latency,
response code, and a body preview, with no response headers. The worker
keeps completed attempt history for 30 days from the attempt. Delivery records expire 30 days
after terminal settlement. Pending deliveries remain available while an endpoint is disabled.

### Alerts and capture health (#139)

Full behaviour: [alerts](alerts.md). Contracts: `packages/contracts/src/alerts.ts` and `capture-health.ts`.

`GET/POST /api/projects/:projectId/alerts`, `GET/PATCH/DELETE .../alerts/:ruleId`, `GET .../alerts/overview`,
`GET .../alerts/preview`, `GET .../alerts/:ruleId/incidents`, and `POST .../alerts/:ruleId/acknowledge` and
`.../test` manage rules of the kinds `match`, `threshold`, `spike`, `silence` and `capture_health`.
`POST /v1/capture-health` (ingest key) stores the latest `logbird.capture-health.v1` report of a producer outbox.

- The worker evaluates every minute, up to the settled watermark that webhook discovery uses, so an event counts once it
  is certain to be stored. A rule whose condition is an absence opens nothing while evaluation lags, while no API server
  has a recent heartbeat, or before it has watched one full window after an outage.
- One evaluation commits rule state, incidents, audit events and queued messages in one transaction. It compares and
  advances `AlertRule.version`, which every edit advances too. `AlertIncident.openKey` is unique, so a rule and group
  have at most one open incident.
- Webhook messages are `WebhookDelivery` rows with an `alertNotificationId`. The delivery worker sends the stored
  notification body and skips an endpoint that has a scope. Emails are `AlertEmail` rows, claimed before SMTP.
- A missing, unreadable, stale or `no_data` report is `unknown`, never `ok`.

### Workspace usage and limits (#154)

Full behaviour: [usage and monthly limits](usage-and-limits.md). Contract: `packages/contracts/src/usage.ts`.

`GET /api/workspace/usage?month=YYYY-MM` (owners only) returns metered events per project and UTC day, queries, refused
work, estimated storage and the limits in force. Each figure carries its basis: `measured`, `at_least`, `estimated` or
`unknown` (null, never 0).

- The statement trigger `IngestReceipt_meter_confirmed_events` counts an event when its receipt goes from unconfirmed to
  confirmed and keeps its receive time. No ingest or recovery code counts, so a new way to confirm a receipt is metered
  without changes. Setting `confirmedAt` back to null would count the event again: do not.
- A monthly event limit is checked in the transaction that claims the receipts, under a per-workspace advisory lock
  (seed 5): confirmed events plus unconfirmed receipts must fit. A refusal rolls the claims back and answers 429
  `quota_exceeded`. At a spent limit, new events are refused before the lock and the claim. Unlimited is the default and takes no lock.
- A query limit is one compare-and-increment in Postgres before the query runs. Without a limit, queries are counted in
  memory and written every 5 seconds, to the month they were made in.
- Limits come from `WorkspaceLimit`, else the plan in `WorkspacePlan`, else the server defaults. Plans are defined only in
  the operator's `WORKSPACE_PLANS` and ignored unless `WORKSPACE_PLANS_ENABLED` is true: none is shipped (#98).
- `WorkerProgress` records the last outcome of each scheduled job after the worker consumed it. `/readyz?require=worker` and
  `pnpm worker:check` report it: [worker progress](worker-progress.md).

### 5.1 Query language (`q`)

Full reference: [query language and SQL expressions](query-language.md).
```
action:hotel.policy.updated        exact
action:hotel.*                     prefix wildcard
outcome:failure  -env:staging      negation with leading -
actor:usr_42  actor.type:user  actor.name:"Lina Haddad"
tenant:biz_7  tenant.name:"Azure Hotels"  executor:crm-worker  executor.type:worker
executor.name:"CRM worker"  actor.email:lina@example.com  impersonator:usr_1
parent:evt_123  job:456
target:hotel_123  target.type:hotel  operation:op_101  request:req_abc  trace:…  source:channel-manager
record:hotel:hotel_123             exact type and id on the same target; record:* means any target
attr.metadata.plan:pro             attribute map lookup (wildcard * allowed at end)
impersonator:*  -tenant:*          field:* = field present (non-empty value); -field:* = missing.
                                  Works for every core column and attribute key; x* stays a prefix match
severity:critical  category:hotel  id:<event id>
"free text"  or  bare words        token search over description/actor/tenant/target names
a OR b, (a OR b) c                OR and parentheses; implicit AND binds more tightly
                                  max 4096 UTF-8 bytes, 64 terms, 16 nesting levels
```
Parser lives in `packages/clickhouse/src/query` → parameterized SQL (never string-concatenate user input).
Unknown `field:` prefixes are treated as `attr.<field>`, except a `changes` key that is not `changes.field`,
`changes.before` or `changes.after` (in any letter case), which is refused (422 `invalid_query`, `unknown_field`):
the `changes` list is never stored as attributes. `change.before` and `change.after` take a field and value pair.
Ship unit tests for the parser.

#### 5.1.1 Query language v2 (2026-11-05)
Additive; every v0 query keeps its meaning. Field catalog (keys, aliases, types, columns): `QUERY_FIELDS` in
`packages/contracts/src/query.ts`.
```
attempt:>2  attempt:>=2  conformance:<50  attempt:<=3        comparisons on number/date fields and attributes
duration_ms:[100 TO 500]   duration_ms:{100 TO 500}           inclusive / exclusive range; * = open end ([2 TO *])
occurredAt:>2026-11-01  occurredAt:[2026-11-01 TO 2026-11-03T12:00:00Z]
                                  dates: YYYY-MM-DD (UTC midnight) or ISO-8601; the explorer time range still applies
action:/booking\.(created|cancelled)/   RE2 regex, Lucene semantics: anchored to the whole value
action:(booking.created OR booking.cancelled)   value group = IN list (OR only; members may use trailing *)
-outcome:(failure OR denied)      negated group = NOT IN
metadata.channel:whatsapp         unknown dotted keys are attributes (= attr.metadata.channel)
attributes.foo.bar:x              `attributes.` is an alias of `attr.`
a AND b,  NOT a                   explicit AND / NOT keywords (upper-case), same as adjacency / leading -
```
Attribute values are strings; with comparisons/ranges they are read as numbers
(`toFloat64OrNull(attributes[k])`), or as dates when the bound is a date. Rows whose value does not convert never
match. Array fields (`target`, `target.type`, `target.name`, `changes.field`, `changes.before`, `changes.after`) match when any element matches; any other `changes.*` key is refused (422 `invalid_query`, `unknown_field`).
`record:<type>:<id>` checks a single target for both fields, splitting the value on its first unescaped colon. See [record selector escaping](query-language.md#query-language-langquery-default).
`change.before:<field>:<value>` and `change.after:<field>:<value>` check a single change for both, split and escaped the same way. A trailing `*` is a prefix. A value that is not a pair is refused (reason `type`, or `syntax` when text follows the pair directly).

Errors: HTTP 422 `invalid_query`, `details` = `QueryErrorDetails` (`lang`, `reason`, `start`/`end` UTF-16 offsets,
`hint`), e.g. `attempt:>abc` → reason `type`, span of `abc`, hint `attempt is a number`.

Server follow-ups: `_exists_:field` aliases `field:*` (including NOT). Date bounds accept
`now`, `now-7d`, `now+1h`, units s/m/h/d/w and optional `/d` UTC-day rounding; one clock
instant per compilation, values remain parameters. Query errors may include optional
`replacement: { start, end, text }` for KQL `f = v`, `f != v`, `!f:v`, `&&`, `||`.
Suggestions accept q/lang/from/to and return `complete`; see the query-language reference
for sample bounds and counts. Execution SQL syntax errors use UTF-16 spans as validation does.

#### 5.1.2 SQL mode (`lang=sql`)
`q` is a ClickHouse boolean expression only (`job_attempt > 2 AND attributes['metadata.channel'] = 'whatsapp'`).
The server never runs anything but its own statement: `SELECT … FROM logbird.events WHERE project_id = {p} AND
timestamp >= {from} AND timestamp < {to} AND (<expr>)`. Before running, it validates `<expr>` by asking ClickHouse
for `EXPLAIN AST` of the wrapped statement and walking the tree: the tree must be exactly our template (one SELECT,
one table, no SETTINGS/FORMAT/UNION/JOIN/WITH), and `<expr>` may contain only literals, identifiers in
`SQL_ALLOWED_COLUMNS` (plus lambda parameters), and functions in `SQL_ALLOWED_FUNCTIONS`. Subqueries, table
functions, query parameters, `system.*`, dictionaries, `arrayJoin`, and comments/semicolons are rejected. Queries
run as ClickHouse user `logbird_query` (readonly=2 CONST, SELECT on `logbird.events` + rollups only, settings profile
with CONST resource/safety limits including max_execution_time, max_rows_to_read, max_memory_usage, max_result_rows). Console endpoints only; `/v1`
rejects `lang=sql`. A free-form SQL console is out of scope for the cloud product (possibly a future self-host
instance-admin feature).

Isolation is layered: (1) query-language values compile to parameterized SQL; (2) SQL expressions pass the lexical
scan, EXPLAIN AST baseline comparison and allowlists; (3) the readonly query account has SELECT-only grants and
CONST safety/resource limits; (4) row policies on events, events_by_minute, entities and attribute_keys enforce
`project_id = getSetting('SQL_logbird_project')` for `logbird_query`, plus the tenant binding for scoped reads (§5.2). Each restricted query sends its authorized
project in `clickhouse_settings`; validation-only EXPLAIN uses a sentinel project. Missing bindings fail closed.
Companion `USING 1 TO ALL EXCEPT logbird_query` policies preserve the main user's access. The binding is trusted
server input, not a substitute for HTTP authorization; holders of database credentials can choose the binding.
Keep the SQL guard, including rejection of SETTINGS. Self-hosters re-run
`pnpm --filter @logbird/clickhouse create-query-user` in a maintenance window before restarting the updated
server. The idempotent script preserves credentials and checks the accepted `SQL_` custom prefix without changing
server configuration. See the query-language security model for the verification and operational boundaries.

### 5.3 Support cases

Session routes under `/api/projects/:projectId/cases` and `/support`. [Support cases](support-cases.md) describes them;
`packages/contracts/src/cases.ts` and `questions.ts` define them. Rules an implementation must keep:

- Every event read of a case is scoped to its tenant (as a read scope, outside the query) and its environment.
- A reference, record id or ticket id travels in a body, so those reads are POST. Case links hold opaque ids only.
- A change locks the case and reads membership, role, grants and `revision` again before it writes.
- Only event ids are stored. Both summaries are built from a fresh read and never cached or stored.
- The `customer` part of a customer summary holds only admin labels, fixed text, plain numbers and times.
- Changes are read one by one, each with its own record and commit. A match, a confirmation or a shown value needs one
  change of the asked record to hold all of it. A change whose record is not settled counts as undecided, never as a match,
  and a case about a record never shows the values of another.

## 6. Postgres model (Prisma)

better-auth tables (user, session, account, verification) + organization plugin (organization, member,
invitation) + app tables:
- `Project { id, organizationId, name, slug (unique per org), description?, retentionDays=90, maintenanceGeneration BigInt=0, createdAt, updatedAt }`
- `ApiKey { id, projectId, name, kind (ingest|read), prefix, hash (unique), createdById?, createdAt, lastUsedAt?, lastUsedUserAgent?, replacesKeyId?, revokedAt?, scope Json?, embedOrigins String[], expiresAt? }`
  (`scope` non-null = a `scoped-read` key in the API)
  (`replacesKeyId`: set on a rolled key, pointing at the key it replaces; `lastUsedUserAgent`: sampled with `lastUsedAt`)
- `SavedView { id, projectId, name, description?, state Json, createdById?, createdAt }` — `state` = `{ q?, lang?, range?,
  columns?, labels?, question? }`; `labels` (≤ 20) are display names for entity terms of `q` (`tenant:biz_5` → "Bayt Al Rimal"),
  purely presentational; `question` is the support question `q` was compiled from (422 unless they say the same;
  left out of the response once it compiles to another query).
  The server also stores `changePairs: true` when `q` uses `change.before` or `change.after` as
  pairs. Without it those names are attributes, as up to 0.6.1: the response spells them `attr.change.after` in `state.q`
  and lists the earlier spellings in `legacyQueries`, which the console uses to open old links. The marker is never returned
- `InvestigationCase { id, projectId, title, tenantId, environment, recordType?, recordId?, ticketRef?, question Json?,
  status (open|resolved), visibility (restricted|project), revision, createdById?, creatorMemberId?, assigneeMemberId?,
  createdAt, updatedAt }`. Access follows the **membership** ids, which end with the membership.
- `CaseGrant { caseId, memberId, access (view|edit) }`, `CaseEvidence { caseId, eventId, forCustomer, addedById?, addedAt }`
  (ids only, never event content), `CaseHistory { id, caseId, type, actorId?, at, details Json }` (append-only)
- `SupportSettings { projectId, ticketUrlTemplate?, customerPolicy Json, updatedAt }`
- `AlertRule`, `AlertIncident`, `AlertNotification`, `AlertEmail` and `CaptureHealthReport`: see [alerts](alerts.md)
- `UsageMetering`, `WorkspaceEventDay`, `WorkspaceEventMonth`, `WorkspaceRequestMonth`, `WorkspaceLimit`, `WorkspacePlan`: see [usage and monthly limits](usage-and-limits.md); `WorkerProgress`: see [worker progress](worker-progress.md)
- `RetentionRun { id, projectId, kind=retention (retention|ingest_repair), retentionDays, cutoff, startedAt, heartbeatAt?, finishedAt?, status, deletedEvents?, error? }`
- `ExportManifest { exportId, namespace, organizationId, projectId, apiKeyId?, viewerTokenId?, kid, jws, createdAt }` — no
  project foreign key: it outlives the project
- `ProjectSafeguard { id, projectId, kind (retention_lock|retention_pause|export_approval), reason, created*, releaseRequested*?, released*? }`
- `WorkspaceDeletion { id, organizationId (unique), requestedById, status (pending|running|failed|completed), requestedAt, completedAt?, projectsTotal, projectsDeleted, attempts, nextAttemptAt, leaseUntil?, lastError? }` — no
  foreign keys: it outlives the workspace. `organization.deletionRequestedAt` marks the closed workspace
- `AccountDeletion { userId, deletedAt }` — receipt, no foreign key
- `EvidenceRequest { id, projectId, scheduleId?, format, from, to, q, reason, status (pending|approved|rejected|canceled), requested*, decided*?, expiresAt?, lastExportId? }`
- `EvidenceSchedule { id, projectId, cadence (daily|weekly|monthly), format, q, reason, created*, nextRunAt?, disabledReason? }`

## 7. Auth

better-auth with **email OTP sign-in only** (`emailOTP` plugin, `disableSignUp: false` → first OTP creates the
user) + `organization` plugin. OTP + invitation emails are react-email templates in `packages/email`, sent via
SMTP (Mailpit locally). After first sign-in the user has no org → onboarding creates one.

`AUTH_SIGNUP=restricted` (`packages/auth/src/signup-policy.ts`) limits new accounts to `AUTH_SIGNUP_DOMAINS`, pending
email invitations and active invite links limited to the address's domain, and workspace creation to those domains.
`GET /api/signup-mode` (no session needed) tells the console the mode (`open|restricted`) and, signed in, whether the
caller may create a workspace; it never lists the domains. The login, join and invite-link copy and onboarding follow it (#355).

Two limits guard the OTP routes, both in Redis and shared by every replica. `AUTH_RATE_LIMIT_PER_MINUTE` counts
state-changing auth requests per client address (`apps/server/src/rate-limit.ts`). Per-address budgets
(`apps/server/src/otp-budget.ts`, #154) count codes requested per hour and day and codes tried per hour for one email
address, whichever client asks, keyed by an HMAC of the address. Past a budget every OTP route answers 429
`rate_limited` before anything is looked up, so the answer is the same for known, unknown and refused addresses. OTP
routes accept only JSON bodies. See [sign-in code budgets](self-hosting.md#sign-in-code-budgets).

### 7.1 Console authorization

The explicit mutation policy is `apps/server/src/middlewares/require-role.ts`.
Roles are resolved from current membership in the project's organization, which must
match the active workspace. Comma-separated better-auth roles grant the union of
recognized permissions; unknown roles grant nothing. Unlisted console mutations
are denied, including for owners. Authentication endpoints under `/api/auth/*`
are delegated to better-auth (self-service profile/session/workspace creation and
invitation acceptance remain available; organization administration uses its role ACL).

| /api operation | Owner | Admin | Member |
|---|---|---|---|
| better-auth organization update | yes | yes | no |
| better-auth organization delete | no: disabled, it would leave the events in ClickHouse | no | no |
| GET / POST workspace deletion | yes (GET with `id`: whoever requested it) | no | no |
| GET / POST account deletion, POST account deletion code | self-service (refused for the last owner of a workspace) | self-service | self-service |
| better-auth invite/cancel invitation, manage members | yes | yes (owner safeguards apply) | no |
| better-auth profile/session, create workspace, accept/reject invitation, leave workspace | self-service | self-service | self-service (last-owner safeguards apply) |
| POST projects | yes | yes | no |
| PATCH project: name, description, retentionDays, setupDismissed, retentionReviewed | yes | yes | no |
| DELETE project | yes | yes | no |
| POST project keys / POST project key roll / DELETE project key | yes | yes | no |
| POST / PATCH / DELETE project alert rule, POST alert test | yes | yes | no |
| POST project alert acknowledge, GET project alerts | yes | yes | yes |
| POST project views | yes | yes | yes |
| DELETE project view | any | any | own only (others return 404) |
| PATCH support settings | yes | yes | no |
| POST support lookup / open a case | yes | yes | yes |
| Read, change, share, resolve or reopen a case | any | any | by case access ([support cases](support-cases.md)); others return 404 |
| POST / DELETE project sample-data | yes | yes | no |
| POST project test-event | yes | yes | no |
| POST project safeguards | yes | yes | no |
| POST / DELETE safeguard release-request, POST safeguard release | yes; asking and confirming take two different owners | no | no |
| POST evidence-requests | yes | yes | yes |
| POST evidence-request approve / reject | yes, not own | yes, not own | no |
| POST evidence-request cancel | any | any | own only |
| GET evidence-request export | own only | own only | own only |
| POST / DELETE evidence-schedules | yes | yes | no |
| POST workspace invite-links / DELETE workspace invite-link | yes | yes | no |
| POST invite-links/:token/accept | valid invitation | valid invitation | valid invitation |
| GET export, workspace activity and other workspace/project reads | yes | yes | yes |
| GET workspace invite-links | yes | yes | no (contains bearer invitations) |
| GET workspace usage | yes | no | no |
| GET workspace/export | yes | no | no |

See [event exports](exports.md) for complete original payloads, CSV/JSONL schemas, fixed query clocks and file-to-record verification, and
[export evidence](export-evidence.md) for signed manifests, export approval, evidence schedules, retention locks and retention pauses.

Link acceptance requires a session and valid token, domain, expiry and remaining
uses, independent of an existing workspace role. Public invitation previews remain
public. Role denials return 403 with code `forbidden` and message
`Workspace owner or admin access required.` (`Workspace owner access required.` for a safeguard release). Tenancy misses return 404 without project data.
`GET /api/me` exposes fresh stored membership roles, including comma-separated roles.
All project updates are administrative, even setup flags. Saved views are shared
for reading, but members can delete only their own; admins can moderate any view.

Both lowering retention (PATCH body `confirm`) and project deletion (DELETE query
`?confirm=<slug>`) require the exact project slug. Missing or incorrect confirmation
returns 422 `confirmation_required` before any destructive work. Deletion confirmation
is an additive request field with newly enforced validation; clients must send it.

## 8. UI / UX (apps/app) — the bar is "Linear / Vercel / PostHog quality" on shadcn

Design: shadcn (UI SDK primitives in `packages/ui`), Geist + Geist Mono,
neutral palette with one accent, light + dark (system default), dense-but-calm tables, monospace for ids/actions,
consistent outcome colors (success=emerald, failure=red, denied=amber, partial=orange, unknown=slate,
critical severity=red badge). Every async surface has skeleton, empty, and error states. Keyboard-first: ⌘K
command palette, `/` focuses search, `j/k` moves in the event list, `esc` closes panels. All explorer state lives
in TanStack Router search params (shareable URLs, back/forward works). Responsive down to tablet; usable on phone.

User journeys (each must work end-to-end against the real server):
1. **Sign in**: `/login` email → `/login/verify` 6-digit OTP (input-otp, paste support, resend with cooldown) →
   redirect to the onboarding step that is missing, else to the project this browser visited last, else to the most
   active project of the workspace (see `GET /api/workspace/setup`).
2. **Onboarding** (resumable): you (name) → create workspace (org) → create first project (name, retention) →
   "Send your first event". `/` and every post-sign-in redirect follow `GET /api/workspace/setup` →
   `onboarding.next`, so leaving and coming back resumes at the missing step; the wizard's progress reflects real
   state. The first-event step reuses the Setup page's component: ingest key shown once (copy), curl / SDK / fetch
   snippets pre-filled, a **live waiting indicator** that polls setup every 2.5 s and flips to the received event,
   "Send a test event" (stored with `source: logbird-test`; completes only the first-event step), "Load sample data" (never counts) and "Skip for now" → Overview. The workspace step pre-fills
   the name from `GET /api/onboarding/workspace-name` (selected, so typing replaces it). The full-screen wizard is only
   for a workspace's first project: later projects are created from a dialog inside the app shell (Projects page and
   switcher → New project) that lands on the new project's Setup page.
   Invited people land on `/accept-invitation/$invitationId` (signed-out preview → OTP as the invited email → accept /
   decline; expired, accepted, canceled and wrong-account states).
3. **Overview** (`/p/$projectId`) shows unacknowledged alerts and delivery problems, followed by event totals,
   active actor IDs and failed or denied events for the selected range. Select an outcome to open the filtered
   Explorer. Ranked actions, actors, tenants and executors link to filtered events or entity pages.
   **Alerts** (`/p/$projectId/alerts`) lists rules, their history and open alerts.
4. **Explorer** (`/p/$projectId/events`): query bar with syntax highlighting + autocomplete (fields, values from
   facets/entities), time range picker (presets 15m/1h/24h/7d/30d + custom), histogram (drag to zoom), facet
   sidebar (collapsible; counts; click to include, alt-click to exclude), virtualized table (TanStack Table +
   Virtual) with configurable columns and infinite scroll, live-tail toggle. Row → right **event sheet**:
   human sentence, outcome/severity, actor vs executor vs impersonator cards, tenant, targets (each clickable →
   follow), changes diff table, causation breadcrumb + "view operation", context ids (copy), attributes table,
   raw JSON (collapsible, copy), "copy as curl / link".
5. **Follow anything**: entity pages for actors (`/p/$projectId/actors/$id`), tenants, executors (workers/jobs) and
   targets (records): header + stats, activity chart, top actions, outcome split, related entities, full timeline
   (same explorer component, pre-filtered). Directory pages list entities with fuzzy search.
6. **Operation view** (`/p/$projectId/operations/$operationId`): causation tree (parent → children), each node
   with outcome dot, executor, timing; waterfall-style timing bar.
7. **Saved views**: save current explorer state, list in sidebar, share by URL ("Copy link" on each card and on the
   open-view banner). Entity pages save "<name> — <range>" in one click (with Undo); views show entity terms by name
   ("Tenant: Bayt Al Rimal") from their stored labels.
8. **Fields** (`/p/$projectId/fields`) shows discovered fields, samples and conformance across the selected range.
   The fields response includes `eventCount` and `operationOrRequestCoverage`, counting each event with either ID once.
   The `occurredAt` row measures usable event times supplied in the payload. The `timestamp` row includes receive-time
   fallbacks. If the payload scan exceeds its query budget, the server omits `occurredAt` and the console shows it
   as unmeasured. Older servers omit both summary fields and report stored time for `occurredAt`.
9. **Settings**: project general (name, description, slug), **retention** (select from options; lowering opens a
   destructive confirm dialog requiring the slug, explains permanent deletion; shows last purge + oldest event),
   **API keys** (create dialog → secret shown once with copy + snippet; an uncopied secret is never lost to Escape or
   a backdrop tap — the dialog asks first; list with kind badges + hints, last used and the client that used it,
   **Roll** → replacement shown once while the old key stays valid → "Revoke old key", revoke confirm), workspace members + invite by email, **workspace activity** (Logbird's own audit stream,
   rendered with the same explorer components; see the [activity action catalogue](workspace-audit.md)), danger zone (delete project).
10. **Setup** (`/p/$projectId/setup`, replaces Docs / Quickstart; `/docs` redirects): live checklist from
    `GET /api/projects/:projectId/setup` with one section per step (inline ingest/read keys, first event, envelope
    coverage with "find missing" explorer links, operationId, retention review, invite), followed by the envelope
    semantics, query language cheatsheet and keyboard shortcuts. The overview shows a compact, expandable checklist
    card until setup is complete or dismissed (workspace-wide, reopened from Setup); the sidebar shows "Setup n/m".
    Both are shown to owners and admins only (every remaining step is theirs); members can still open Setup.

App shell: collapsible left sidebar (workspace switcher, project switcher, nav: Overview, Explorer, Actors,
Tenants, Workers, Records, Fields, Saved views, Settings; footer: theme toggle, docs, user menu), top bar with
breadcrumb + time range + ⌘K. Use TanStack Query for all data (query keys per project/range/q, prefetch in route
loaders, `placeholderData: keepPreviousData` for filters), TanStack Form for forms, sonner for toasts.

## 9. Synthetic hospitality data (`packages/seed`)

Generate synthetic hospitality and accounting records without connecting to customer
systems. The maintainers dogfood through their own Acme demo workspace: project
`StayDesk` contains approximately 300k hospitality events over 60 days with weekday
and hourly seasonality; `Ledger demo` contains approximately 5k accounting events.
The neutral seed profile supplies generic names for screenshots.

The dataset includes 30 hospitality businesses, their websites, 150 staff members,
support impersonation, API-key actors and scheduled activity. Workers use the seed's
queues `guest-sync`, `catalog`, `localization`, `site-preview` and `ledger-posting`.
Actions illustrate hospitality, content, access and accounting changes. Operation
trees connect requests, jobs and record changes; retries, failures, denied and unknown
outcomes exercise the envelope. Some events intentionally omit recommended fields
or include custom fields to exercise conformance. The demo command creates the
`demo@logbird.local` login as owner of Acme; development OTPs arrive in Mailpit.
