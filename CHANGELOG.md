# Changelog

## Unreleased

## 0.7.1

A patch release on 0.7.0. It has no database migration, removes or renames no setting and changes no SDK or public API call.

### Highlights

- Owners can download a whole workspace as one ZIP under **General** in **Workspace settings**: events with original payloads, settings, saved views, members and workspace activity. (#461)
- Sign-in codes are limited for each email address across API replicas: 10 requests per hour, 30 per day and 20 verification attempts per hour. (#463)
- Operators get scheduled offline Compose backups that a separate recovery host verifies, an external monitor with a static status page, and a rehearsal that removes deleted workspaces and accounts again from a restored backup. All three run from a checkout. (#458, #459, #460)

### Changes

- Behind Cloudflare and a proxy that doesn't trust forwarded headers (Coolify's default), set `LOGBIRD_CLOUDFLARE_RANGES` on the console so rate limits and audit context use the visitor's address, not a Cloudflare edge address that changes between requests. Off by default. [Behind Cloudflare](docs/coolify.md#behind-cloudflare-client-addresses)
- Sign-in codes are limited to 10 requests per hour, 30 per day and 20 verification attempts per hour for each email address across API replicas. Requests over the limit return 429 with `Retry-After`. These routes accept only JSON, as they did in 0.7.0. [Configure sign-in code limits](docs/self-hosting.md#sign-in-code-budgets) (#154)
- Owners can download a [workspace export](docs/workspace-export.md) under **General** in **Workspace settings**. The ZIP includes events with original payloads, settings, saved views, members and workspace activity. The manifest identifies projects whose events need approval and were omitted. (#50)
- At the monthly event limit, Logbird rejects new batches before reserving storage for them. This reduces delays for other workspaces. [At the limit](docs/usage-and-limits.md#at-the-limit)
- Logbird checks the monthly event limit before replacing sample data.
- A server with plans turned on logs `usage.plan_not_configured` at startup when workspaces have a plan that is not in `WORKSPACE_PLANS`, because such a plan limits nothing. [Plans](docs/usage-and-limits.md#plans)
- In a checkout, `pnpm capacity` checks usage counts and limits under a bounded load of fictional events and reports times. [Capacity and quota acceptance](docs/capacity-acceptance.md)
- [Scheduled offline backups](docs/compose-backup.md): `scripts/compose_backup.py` fences a single-host Compose or Coolify installation, stops it, captures Postgres, ClickHouse and Redis, encrypts and uploads the set, and starts the same containers again. A separate recovery host downloads and verifies the set before the job reports success. Without `--execute` it only inspects. It never restores, migrates or removes anything. (#459)
- [External monitoring](docs/external-monitoring.md): `packages/monitor` checks `/readyz`, `/readyz?require=worker` and a canary event that it sends and reads back, from a host outside the deployment. It alerts after repeated failures and on recovery, and writes `status.json` and a static status page. It needs Node only. (#460)
- After a restore, `apps/server/reconcile-deletions.ts` replays workspace and account deletions that were accepted after the backup was taken, from an inventory you captured and keep outside the backup. It runs only against isolated databases with `scratch` in their names, and the first run is read-only. It can finish an accepted deletion after the person who asked for it has left. [Rehearse reconciliation](docs/account-and-workspace-deletion.md#rehearse-reconciliation-on-an-isolated-restore) (#458)
- The package READMEs and guides install the twelve TypeScript packages from npm. The GitHub Release still attaches the same tarballs. [Install](docs/integrating-a-backend.md#install-the-sdk) (#462)

### Upgrade notes

- From 0.7.0, set `LOGBIRD_VERSION=0.7.1`, pull, and start the API and worker before the console, as in the [upgrade steps](docs/self-hosting.md#upgrades-and-backups). The migrate service still runs first and finds nothing to apply in Postgres or ClickHouse.
- From a release before 0.7.0, follow [Upgrade to 0.7.0](docs/self-hosting.md#upgrade-to-070) with 0.7.1 as the target, and read the [0.7.0](#070) section.
- Sign-in code limits need no setting and cannot be turned off. Raise `AUTH_OTP_SENDS_PER_ADDRESS_PER_HOUR`, `AUTH_OTP_SENDS_PER_ADDRESS_PER_DAY` or `AUTH_OTP_ATTEMPTS_PER_ADDRESS_PER_HOUR` if people share a mailbox or sign in on many devices. Both Compose files pass the three variables to the API. They use the Redis that the per-client limit already uses, and answer 503 while it is unavailable.
- A mailbox is limited only when every API replica runs 0.7.1. A 0.7.0 replica still answers sign-in requests without counting them.
- The sign-in code routes under `/api/auth` accept only `application/json` and answer 415 to anything else. This is unchanged: 0.7.0 already refused other bodies.
- `LOGBIRD_CLOUDFLARE_RANGES` is read by the console and is empty by default. `docker-compose.coolify.yml` passes it; with `docker-compose.yml`, add it to the `app` service yourself. Rate-limit buckets move from Cloudflare edge addresses to visitor addresses when you set it.
- A server with plans turned on may log `usage.plan_not_configured` at the first start. Add the named plans to `WORKSPACE_PLANS`, or leave them if you mean those workspaces to be unlimited.
- The SDKs change only their version number. The Python, Go, PHP and Java SDKs and `Logbird.EntityFrameworkCore` are still used from a checkout.

### Recovery and rollback

- To return to 0.7.0, set `LOGBIRD_VERSION=0.7.0` and start the API and worker before the console. There is no data step. Sign-in counters in Redis expire with their hour or day.
- After a rollback the workspace export is gone from the console and from `GET /api/workspace/export`, sign-in codes are limited per client address only, and the 0.7.0 console ignores `LOGBIRD_CLOUDFLARE_RANGES`.
- A restore can bring back deleted workspaces and accounts. Keep an inventory of accepted deletions outside the backup. The [reconciliation tool](docs/account-and-workspace-deletion.md#rehearse-reconciliation-on-an-isolated-restore) runs only on local scratch copies. Logbird has no verified production replay procedure yet. Keep traffic blocked until you have reapplied and checked each deletion using a separately verified procedure.
- A backup set that the recovery host verified has been downloaded, decrypted and checked. It has not been restored. Run the [fresh-target drill](docs/backup-disaster-recovery.md#isolated-restore-drill) to know that you can recover from it.

### Known limits

- Nothing schedules the backup job or runs the monitor for you. Each needs a host, a schedule and a receiver for alerts that you set up. No alert from the monitor has been shown to arrive from a hosted deployment.
- The backup job takes the installation offline while it captures. It supports one Linux host with one healthy app, server, worker, Postgres, ClickHouse and Redis 7. External databases, scaled replicas, shared queues and Dragonfly need their own procedure.
- The monitor does not cover sign-in email, TLS certificate expiry, disk, memory or backups, and cannot tell its own network failure from an outage.
- The deletion replay covers workspace and account deletions only, not standalone project removals or retention.
- A workspace export gives each project 15 minutes and the archive two hours, and cannot be resumed. It leaves out the events of projects with export approval, API keys, sessions, webhook secrets, alert rules and support cases. `manifest.json` lists what is missing.
- Sign-in windows are fixed clock hours and UTC days, so a burst across a boundary can reach twice the hourly number. Anyone who knows an address can use up its budget until the window ends.
- `pnpm capacity` was run on one workstation only. It says nothing yet about a hosted deployment. [What remains](docs/capacity-acceptance.md#what-only-the-hosted-deployment-can-show)
- The known limits of [0.7.0](#070) still apply.

## 0.7.0

This release includes [0.6.1](#061), which was never published. Read both sections when you upgrade from 0.6.0.

### Highlights

- Search for a field and its value on the same change with `change.after:status:PUBLISHED` and `change.before:status:DRAFT`. Each change can also state which record it belongs to and whether it was committed. Queries that used these two names for attributes need an `attr.` prefix. (#410)
- New TypeScript packages store an event in the transaction of the change it describes (`@logbird/outbox`), rebuild what a record held (`@logbird/investigation`), show history inside your product (`@logbird/embed`) and find writes in your code that record no event (`@logbird/cli`).
- Projects can have alert rules, support cases, signed exports and two-person export approval. Owners can read their workspace's usage and delete a workspace with all its events.

### Breaking changes

- `change.before` and `change.after` in a query now take a field and value pair. In queries that your code, API clients or bookmarks send, write `attr.change.after` for an attribute with that name. A plain value is refused with 422 `invalid_query`, and a value with a colon reads as a pair without an error. Saved views and webhook filters stored before the upgrade keep their meaning. [Query language](docs/query-language.md#a-field-and-its-value-on-the-same-change) (#410)
- TypeScript: add `ingest_warning` to exhaustive switches on `LogbirdWarning`. `context.client.device` is now a `string`.
- Operators must follow the [upgrade steps for 0.7.0](docs/self-hosting.md#upgrade-to-070): stop every old API server and worker, migrate, then start the new ones together.

### Changes

- Search for a field and its value on the same change with `change.after:status:PUBLISHED` and `change.before:status:DRAFT`, in the API, the console, exports and webhook filters. The SDKs add `changeTerm` and `EventSearch.ChangeAfter`/`ChangeBefore`. (#410)
- An event that changes several records can state on each change which `record` it belongs to, that record's version, and what is known about the `commit`. Logbird returns what was stated and never infers it. Both SDKs accept it, and `changesBetween` and `AuditChanges.Between` can add it to every change. [Changes to several records](docs/concepts.md#changes-to-several-records)
- A list that combines several `changesBetween` or `AuditChanges.Between` results keeps their `changes_truncated` warnings. The TypeScript client reports one for each cut comparison.
- New package `@logbird/outbox` stores an event in the PostgreSQL transaction of the change it describes and delivers it from a worker. It reports backlog, refused events and lost receipts. `transactionAudit` adds the actor, tenant and correlation of a request and the id of the transaction. `@logbird/sdk/delivery` has the preparing and sending steps for a store of your own. [Outbox](packages/integrations/outbox/README.md)
- New package `@logbird/investigation` rebuilds what a record held at a version or time, compares two points, follows causes and plans a recovery that your application checks and applies. It relies only on what events state about their commit, for the whole event or on each change, and reports statements that contradict each other. [Investigation](docs/investigation.md)
- New package `@logbird/embed` shows history inside your product, as an element, in React, in Vue or without markup. The browser reads with short-lived viewer tokens. [Embed](packages/embed/README.md)
- New package `@logbird/cli`: `logbird init` plans the setup of a TypeScript application, and `logbird coverage` fails a pull request that adds a write without an event. [CLI](packages/cli/README.md) A VS Code extension shows the same report. It is not published: build the VSIX from a checkout. [Extension](packages/editor-extension/README.md)
- In a checkout, `pnpm logbird` can also check a self-hosted installation, back it up, prove the backup by restoring it, and rehearse an upgrade. Nothing is written without `--execute`. [Operator commands](docs/operator-commands.md)
- The server can serve Prometheus request metrics on a separate private port. Off unless you set `METRICS_PORT`. [Request metrics](docs/self-hosting.md#request-metrics)
- New packages for AI agents: `@logbird/agents` records a run's request, tool attempts, approvals, outputs and cost without prompts or tool data, and `@logbird/mcp` lets an AI client read one scope of the history. [Agents](packages/integrations/agents/README.md) · [MCP server](packages/integrations/mcp/README.md)
- `@logbird/prisma` states on each change the `record` it belongs to when the primary key is known, an optional `version` column, and whether the write's transaction committed. It says `unknown` when it cannot tell. A root write after a raw `BEGIN` is now reported as uncertain. [What each change states](packages/integrations/prisma/README.md#what-each-change-states)
- Examples for the Next.js App Router and NestJS, with helpers and agent instructions to copy, and a Prisma example that records some models durably and others automatically. They run from a source checkout. [Next.js and NestJS](docs/integrations.md#nextjs-and-nestjs)
- .NET applications on EF Core and PostgreSQL can store an audit event in the same transaction as the change and deliver it from a worker, with health and repair. See the [EF Core outbox](sdks/dotnet/src/Logbird.EntityFrameworkCore/README.md), which is not on nuget.org: reference the project or pack it locally. It can share one table with the TypeScript outbox. For other databases, `Logbird.Delivery` has `EventPreparer` and `EventSender`.
- SDKs for Python (Django, FastAPI, SQLAlchemy), PHP (Laravel) and Java, with an example application for each. They are not on PyPI, Packagist or Maven Central: use them from a checkout. [SDK comparison](docs/sdk-compatibility.md)
- A Go SDK with a transactional PostgreSQL outbox, `net/http` request identity, redaction and tenant-scoped record history, and an example service. It runs from a source checkout and is not released as a module. [Go SDK](sdks/go/README.md)
- Support cases tie an investigation to a customer, its evidence and a ticket. They look up a reference, ask fixed questions and build a summary for the customer from allowed facts only. [Support cases](docs/support-cases.md)
- Alert rules watch a project for matches, thresholds, spikes, silence and capture problems, and notify by email and webhook. [Alerts](docs/alerts.md) (#139)
- Owners can read their workspace's usage. An operator can set monthly event and query limits, or define named plans. Nothing is limited by default, and there are no prices or payments. [Usage and monthly limits](docs/usage-and-limits.md) (#154)
- `/readyz?require=worker` and `pnpm worker:check` report a worker that stopped consuming jobs and projects whose retention is late. After the upgrade they report `unknown` until the new worker has run each job once, up to an hour. Plain `/readyz` does not change. [Worker progress](docs/worker-progress.md) (#55)
- Set `LOGBIRD_INTEGRITY_SIGNING_KEY` to get a signed manifest for every completed export, and check a file against it offline with `packages/evidence/verify-export.mjs`. The manifest states its own limits. [Export evidence](docs/export-evidence.md) (#141)
- Projects can opt in to a retention lock, a retention pause, and two-person approval for exports. Evidence requests can be opened on a schedule. A pause stops Logbird's retention runs. It is not an indefinite legal hold: ClickHouse still deletes events 3,650 days after receipt. (#141)
- Owners can delete a workspace with all its events, and people can delete their account. Both ask for a typed confirmation, and an active safeguard or being the last owner stops them. [Account and workspace deletion](docs/account-and-workspace-deletion.md) (#354, #373)
- Creating a workspace now writes the workspace and its owner together. A lost connection between the two no longer leaves a workspace that nobody can open and whose URL slug stays taken. (#354)
- `pnpm orphans` lists stored events whose project or workspace no longer exists. It changes nothing. (#373)

### Upgrade notes

- Run the migrate service before the new API and worker. ClickHouse migration `014_change_attribution.sql` adds five array columns to `events` and changes metadata only. An older server can keep writing to the migrated table. The new API stops at startup if it cannot read them.
- `change.after` and `change.before` were attribute lookups. Saved views, webhook filters and the console's recent searches stored before the upgrade keep that meaning: they are shown as `attr.change.after` and find the same events, with nothing to rewrite and no webhook held. The stored text does not change. Code and bookmarks that send the bare names as a query do need `attr.change.after`: a plain value is refused, and a value with a colon reads as a pair.
- Upgrade the API and the worker together, and save webhook filters with `change.after` or `change.before` pairs only once both run this version. An older worker, also after a rollback, reads such a filter as an attribute lookup, matches nothing and moves past those events. Disable those webhooks before a rollback. [Rolling back](docs/self-hosting.md#webhook-filters-with-change-pairs)
- `IDENTIFIER_FIELDS` and `Redactor.IdentifierFields` now list the identifiers inside a change's `record` and `commit`, which redaction keeps. Any other key there is still redacted. An object or array sent as one of these identifiers refuses the event.
- Install the new packages from the release tarballs together with the `@logbird/sdk` of the same version, and check that npm lists a package before you install it from there. [Install](docs/integrating-a-backend.md#install-the-sdk)
- `changeTerm` and stored per-change records and commits need the upgraded server. Send `metadata.commit` for an investigation that must also work with an older server. [Connecting events](docs/investigation.md)
- Apply the `export_evidence` and `safeguard_fences` Postgres migrations before starting the API and worker. Nothing changes for a project without a safeguard. Safeguards also hold against API servers and workers from earlier releases during a rolling upgrade or rollback. [Upgrade and rollback](docs/export-evidence.md#upgrade-and-rollback) (#141)
- Apply the additive `support_cases`, `alerts`, `workspace_usage` and `workspace_plan` Postgres migrations before starting the API and worker. Usage is counted from the moment `workspace_usage` runs, and creating its trigger briefly blocks event confirmation. Events confirmed by servers of the previous version are counted too.
- Apply the additive `account_and_workspace_deletion` Postgres migration before starting the API, and update every API replica before anyone deletes a workspace or an account. (#354, #373)

### Upgrade from 0.4.1

You can upgrade straight to 0.7.0. The migrate service applies every migration since 0.4.1 in one run: two in ClickHouse and twelve in Postgres. Take a matched backup and rehearse the migrations on a restored copy first. [Steps](docs/self-hosting.md#upgrade-to-070)

- Stop **every** 0.4.1 API server before the new worker starts, including servers outside your Compose project. 0.4.1 does not report heartbeats, so the worker cannot see one that still runs.
- External ClickHouse needs 26.9 or later with `apply_mutations_on_fly`. Both Compose files already use 26.9.
- Webhook filters that contain `client.` or `geo.` names are held until an owner or admin reviews them. In queries that your code, API clients or bookmarks send, write `attr.geo.country`, for example, for an attribute with such a name.
- Before you reopen ingress, check plain `/readyz`, `worker.ready` in the worker log, a fresh worker heartbeat and a test event that you send and read back. `/readyz?require=worker` answers 503 until each scheduled job has run once, up to an hour. Never use it as a container health check.
- `logbird restore --migrate` needs database servers that the checkout can reach. The bundled Compose databases publish no ports: restore the backup on separate servers with the same versions.
- Before you update the SDKs, read the 0.6.0 breaking changes: they scan string values for secrets by default.
- Read the sections for [0.5.0](#050), [0.6.0](#060) and [0.6.1](#061) too.

### Recovery and rollback

- Before a rollback, disable alert rules, let pending deliveries finish, and then disable webhooks whose filter uses change pairs. Follow the [rollback order](docs/self-hosting.md#roll-back-from-070). 0.4.1 also needs all pending retention deletes to finish before it starts.
- Leave the new columns, tables and triggers in place. Safeguards keep holding, but only 0.7.0 or later can release them. An unfinished workspace deletion waits until 0.7.0 or later runs again.
- A rollback of the images does not undo data changes. Use the matched backup to return to the state before the upgrade.

### Known limits

- Workspace deletion supports a single ClickHouse node only.
- The Python, Go, PHP and Java SDKs and `Logbird.EntityFrameworkCore` are not on a package registry.

## 0.6.1

Never published on its own. 0.7.0 contains these changes.

### Highlights

- The .NET SDK reports ingest warnings, keeps paged history searches within the original time window and exposes the applied export range through `ExportWithRangeAsync`.
- Event details preview child events and show client and location filters. Live history can page through bursts of arrivals with the same timestamp.
- Readiness checks now bound the time spent waiting for Postgres, ClickHouse and Redis. Server-wide ClickHouse memory pressure returns a retryable 503.

### Upgrade notes

- Apply the additive [webhook migration](docs/self-hosting.md#webhook-delivery-on-upgrade) before starting the API and worker. A late 410 can no longer disable a re-enabled webhook. Leave the revision column and trigger in place on rollback.
- Deploy the server before the console so the project timestamps, sign-up mode and new history fields are available. Follow the [self-host upgrade order](docs/self-hosting.md#upgrades-and-backups).
- Review any saved webhook filters with literal dates outside 1900–2299. The server now rejects these dates and holds invalid filters for review.
- Both `/health` and `/readyz` report Redis outages as degraded. Use `/livez` for process liveness.

## 0.6.0

### Highlights

- Logbird derives browser, OS and device from incoming user agents. Install a local GeoIP database to add location from an IP address, and search or facet on the stored client and location fields. (#431)
- Capture richer audit trails with request and job context, request summaries, record diffs and action catalogues in the TypeScript and .NET SDKs. The new `@logbird/prisma` extension captures committed top-level writes on Prisma 6 and 7. (#433, #435, #440)
- Both SDKs redact recognizable credentials and payment-card numbers inside strings before sending events. (#434)

### Breaking changes

- TypeScript mocks and custom `Audit` implementations must provide `set()`. Update exhaustive switches on the `LogbirdWarning` union for the new codes. (#433)
- Query fields under `client.*` and `geo.*` are reserved. Use `attr.geo.country:FR`, for example, when you mean an attribute called `geo.country`. Update ad hoc queries and integrations that depended on the old meaning. The upgrade holds potentially affected webhook filters for review and opens affected saved views with explicit `attr.` references and a notice. (#431)
- TypeScript and .NET now scan string values for secrets by default. Review payloads that intentionally contain values matching a detector and configure exemptions before upgrading clients. (#434)

### Self-hoster and SDK upgrade actions

- Follow the [stopped-writer upgrade order](docs/self-hosting.md#upgrades-and-backups). When upgrading from a release older than 0.5.0, drain every old API replica before starting the new worker, including replicas outside Compose. External ClickHouse needs 26.9 or later with `apply_mutations_on_fly`. The migration job adds ClickHouse enrichment columns and applies the PostgreSQL filter-review migration before the API and worker start.
- Review held webhook filters. Confirm the new core-field meaning or save an explicit attribute filter to resume at the existing cursor. The saved-view notice lets you review the rewritten query before making further changes. See [Enrichment fields](docs/query-language.md#event-client-and-location).
- Client parsing is on by default for events that carry a user agent. For IP-based location, mount a local GeoIP2 or GeoLite2 City or Country MMDB read-only and set `GEOIP_DATABASE_PATH` for the server. Existing rows are left as stored. [GeoIP setup](docs/self-hosting.md#optional-ip-geolocation)
- In TypeScript, set `redaction.values.builtins.<detector> = false` for an individual detector or `redaction.values = false` for key and path rules alone. In .NET, call `Redaction.DisableValueDetectors(detectors)` or set `Redaction.ScanValues = false`. The `Redactor(keys, changeFields, replacement)` constructor also scans values by default. Its `scanValues: false` overload restores key and change-field rules alone. Use `keepPaths` or `KeepPaths` for exact exemptions. Explicit redaction paths and change-field matches take precedence. [TypeScript redaction](packages/sdk/README.md#scan-values) · [.NET redaction](sdks/dotnet/README.md#scan-values)
- In .NET, built-in request and job logs advertise `IAuditLog.SupportsScope`. Custom logs keep their existing behavior through the default no-op `Set`. A job's events still inherit the originating parent, but `job.Carrier()` forwards only a parent set in that job's scope or supplied explicitly. An explicit `Context.ParentEventId = null` clears the inherited parent. `AuditFill.Ip` also gates automatic geo and `AuditFill.UserAgent` gates automatic client information. Request summaries, error messages, action catalogue diagnostics and trusted edge geo are opt-in. [ASP.NET Core recipes](sdks/dotnet/src/Logbird.AspNetCore/README.md)
- Use `changesBetween()` or `AuditChanges.Between()` to generate field diffs. TypeScript's `defineActions()` and `typedAudit()` provide compile-time action checks. Review the [Prisma capture policies](packages/integrations/prisma/README.md) before enabling the extension. Nodemailer 10 and Vitest 5 update Logbird's internal dependencies. (#426)

### Recovery and rollback

- Keep matched PostgreSQL and ClickHouse backups and the original revision, image digests and credentials. Block ingress, stop the new worker first and let pending retention deletes finish while the new API reconciles the receipts. Then stop app/server and redeploy the prior revision and role images against the preserved stores. The additive ClickHouse columns can remain. Follow the [retention rollback runbook](docs/self-hosting.md#background-retention-on-upgrade-and-rollback).
- Record each affected webhook and its cursor before rollback. Existing review holds stay in PostgreSQL. Check their status before reopening ingress, and resolve them against the query semantics of the version you are running. Use the [matched fresh-storage restore](docs/self-hosting.md#native-backup-and-fresh-storage-restore) when restoring pre-upgrade state, and reconcile writes accepted after the backup before cutover.

### Known limits

- Value scanning covers recognizable formats and skips strings longer than 65,536 UTF-16 code units. Email, phone, IBAN and IPv4 value detectors are opt-in. Direct HTTP ingestion and previously stored events keep their existing behavior.
- The server enriches new events only. Location is approximate, and IP lookup requires an operator-provided local database. Client versions can be read but cannot be filtered.
- Hono's optional `autoTrack.asParent` can deliver a child without its request event under queue pressure. Hono has built-in TypeScript request summaries. TanStack Start and Nuxt can build them with `captureRequest` from `@logbird/sdk/integration`. Completeness of required target types is checked in development.
- The Prisma extension covers configured top-level writes and commit outcomes it can observe. Review the integration's documented limitations before using it for coverage requirements.

## 0.5.0

### Highlights

- Hourly retention lets ingest continue while ClickHouse applies deletes. Readers see expired events disappear while the deletes are applying, and project Settings shows when the run is preparing, finishing or complete. (#296)
- Release automation can publish the TypeScript SDK and integrations to npm through opt-in trusted publishing. GitHub Releases still attach the verified tarballs and checksums. (#423)

### Changes

**Retention.** Settings shows the hourly run as Preparing, then Finishing while ClickHouse applies its DELETEs, then Completed. Exports of a project whose run is finishing are refused with "Retention is finishing…" and `Retry-After: 60` until the DELETEs are done, normally under a minute. DELETEs still pending after 15 minutes mark the run failed in Settings with ClickHouse's reason; ingest and reads continue. While 20 or more mutations are pending on the events table, the run waits (up to 2 minutes per project, otherwise the next hour), which bounds the extra read latency they cause. Lowering retention, repairs and project or sample deletion are unchanged. The method is described in [docs/SPEC.md](docs/SPEC.md).

**Reads while an outside mutation is pending.** Every Logbird ClickHouse client reads with `apply_mutations_on_fly`. A mutation created outside Logbird whose condition uses `now()`, `rand()` or a subquery cannot be applied that way: while it is pending, console and API reads of the events answer `503 store_maintenance_blocking` ("A maintenance operation on the event store is blocking reads", `Retry-After: 30`). Ingest and `/readyz` are not affected. See "Stuck retention deletes" in [docs/self-hosting.md](docs/self-hosting.md) for finding and cancelling such a mutation.

**Development seed.** Direct development loads coordinate with live writes and recover from interrupted loads. (#390)

### Self-hoster actions

- **Drain every pre-0.5.0 API replica before starting the new worker.** Block ingress, stop `app`, `server` and `worker`, then take matched backups and upgrade with `LOGBIRD_VERSION=0.5.0`. Stop any old API replicas outside Compose too. The worker cannot detect a server that predates heartbeats. With no recent heartbeat or a recent heartbeat that lacks support, the worker falls back to synchronous retention and the project's ingest waits for deletes.
- **Check ClickHouse before upgrading.** Both bundled Compose files already pin 26.9. External deployments need ClickHouse 26.9 or newer with `apply_mutations_on_fly`. The API and worker check this at startup. The Compose migration job applies the additive PostgreSQL changes for API heartbeats and retention verification before startup.
- The ClickHouse writer needs `SYSTEM FLUSH ASYNC INSERT QUEUE` to settle an unresolved claim. If the flush fails at the first background retention fence, Settings records the canceled run and the reason. Synchronous retention and repair also require unresolved inserts to settle before they change stored rows.

### Recovery and known limits

- Before rolling back to a pre-heartbeat API, stop the new worker and let all pending retention deletes finish while the new API is still available to reconcile them. Keep the matched backup and existing credentials. Follow [Stuck retention deletes](docs/self-hosting.md#stuck-retention-deletes) if a mutation blocks rollback.
- If you kill a retention mutation on a derived table, wait for the remaining mutations, then run `node --env-file=.env --import tsx scripts/repair-rollups.ts PROJECT`. Ingest for that project waits during the rebuild. Lowering retention and repairs still use the exclusive project lock.

## 0.4.1

### Highlights

- The console shows recorded field changes in record, actor and tenant histories. Queries can search change values (`changes.before`, `changes.after`) and the support person's name (`impersonator.name`), and Logbird keeps the JSON kind of each change value.
- Every search, facet and export says which time window it read, and `GET /v1/project` tells a read key how far back its history reaches. TypeScript trails built with `trailQuery` must name their window, and `iterateAuditTrail` reads every page of one. A new guide, [Read a record's whole history back](https://github.com/joodlab/logbird/blob/v0.4.1/docs/reading-history.md), shows how to put these together.
- The TypeScript SDK redacts common secret keys by default, accounts for every event through `flush()` and `shutdown()`, and refuses redirects. The GitHub Release attaches the TypeScript packages as tarballs with a `SHA256SUMS` file.

### Changes

0.4.0 was tagged but never published, because a step of the release workflow
failed; use 0.4.1, which contains the same changes and the workflow fix. This is
a minor release because callers must act on several changes. Read
[Breaking changes in 0.4.1](#breaking-changes-in-041) before you upgrade.

**Change history in the console.** Record, actor and tenant histories show the
first two recorded field changes of each event, and a count opens the full
event. Long values show both ends, and the full value on hover or keyboard
focus. On a record page, click a field to see its history, and pick the tenant
when one record ID is used by several tenants. These controls replace or remove
only a matching exact `changes.field` or `tenant` term that constrains the whole
query (including inside a parenthesized AND), and leave terms inside `OR` and
`NOT` groups as they are. Set, removed, null, empty-string
and redacted values read differently, and typed strings show in JSON quotes
(`"10"` is not the number 10). The console recognises only the default
`[redacted]` replacement; custom replacements appear as recorded. Phone rows
name the actor when the description leaves them unnamed, the record activity
tile names its window, operation steps name the executor recorded on each step,
and workspace audit headlines format roles and whole-day retention values.
Within one loaded page, events in the same millisecond are ordered by their
parent links. Live rows follow arrival order. Follow-ups are tracked in #407.
(#405)

**Change value kinds.** Ingest records the JSON kind of each side of a change
(`absent`, `null`, `string`, `number`, `boolean`, `json`). Event reads, JSONL
exports, the CSV `changes` cell and webhook bodies return them as optional
`beforeKind` and `afterKind`. The `before` and `after` text, the CSV headers
and the export schema version are unchanged. Events stored before 0.4.1, or by
an older server during the upgrade, have no kinds, so they cannot tell `null`
from the text "null", or an absent value from an empty string. Send numbers as
numbers and explicit nulls as `null`, omit `before` when a field is created and
`after` when it is removed. Kinds are read metadata, not query fields. (#401, #415)

**Query.** `changes.before` and `changes.after` match the value text of any
change of the event, exactly and case-sensitively. They support prefixes,
regexes, value groups, presence and negation, but no ordered comparisons. They
work in webhook filters and are facet fields; facets on them count elements,
not events. In a filter, each field is matched on its own:
`changes.field:status changes.after:PUBLISHED` also matches an event where
another field became `PUBLISHED`, so open the events to check which field took
the value. A paired filter is tracked in #410. For counts, the two-level facet
`field=changes.field&by=changes.after` does pair each field with its own
values. Only the first 256 changes of an event are indexed. `impersonator.name`
searches the support person's display name, and `impersonator.id` is an alias
of `impersonator`. An impersonator sent with a name and no id is found by
`impersonator.name`, but the event still shows no impersonator (#409). Other
`changes` keys and ordered comparisons against `*` are now refused (see the
breaking changes); the console's switch to SQL keeps such a query instead of
turning it into an attribute lookup. (#404, #415)

**Read windows.** `GET /v1/events` and `GET /v1/facets` return
`range: { from, to }`, and exports send `X-Logbird-Range-From` and
`X-Logbird-Range-To`, which viewer-token browser reads can also see. They are
the bounds the query used: `from` inclusive, `to` exclusive, on `timestamp`, in
ISO 8601 UTC with milliseconds, held to what the store can hold (1900-01-01 to
2299-12-31). The default is unchanged: without `from`, a read covers at most
the 24 hours before `to`. Compare the stated window with the one you meant
before you treat a result as a whole history; a window that is empty after
those bounds still answers 422. If you send sentinel dates outside the store's
range (such as year 1 or 9999), replace them with bounds inside it (up to
`2299-12-31T23:59:59.999Z`) and check the returned `range`. Event detail applies no window. The OpenAPI
document now describes every `/v1` read and its parameters, the sort order
(events in the same millisecond are ordered by id, not by cause) and paging: a
cursor carries no window, so send the first page's `range` back, and paging is
not a snapshot. (#398)

**History horizon.** `GET /v1/project` answers read keys, scoped read keys and
viewer tokens with `retentionDays` and `oldestEventAt`. `oldestEventAt` is the
`timestamp` of the oldest event this caller can find through search, within its
scope, or `null` when it finds none: the first event an ascending search over
the widest window returns to the same caller. It describes what is stored now,
not proof of what happened: retention runs delete older events for good,
raising retention brings none back, and the value can move back when an event
dated in the past arrives, so read it again before each whole-history pass.
`retentionDays` is the project's configured policy, the same for every reader
and the one value new to a scoped reader. It is a policy, not a bound on what a
search returns: between retention runs (hourly, and right after the policy is
shortened) older events can still be found. For a whole-history read, search
from `oldestEventAt` to `2299-12-31T23:59:59.999Z`, the end of the searchable
range; a `to` from your own clock can miss an event dated up to a day after the
server received it. Action prefixes have no index, so for a scope whose action
prefixes match few or none of its tenant's events the route reads those events
until the first match, within the same budget as a scoped search (#408). During
a retention run it answers 503, like search. The TypeScript SDK adds
`readHistoryHorizon(options)` and the .NET read client
`GetHistoryHorizonAsync()`; against a server older than 0.4.1 they fail with
`read_http_error` (status 404) and `LogbirdApiException` (`not_found`). (#411)

**Reading a history back.** The new guide
[Read a record's whole history back](docs/reading-history.md) shows how to
rebuild a record's change history with a read key (when each action happened,
who did it, what changed and what caused what), with recipes for `curl`, the
TypeScript SDK and the .NET read client and a checklist to confirm before you
call a history complete. It is linked from the README, the API reference for
`GET /v1/events`, the query language, concepts, the backend guide and the SDK
README. (#414)

**Ingest cuts and limits.** Ingest indexes at most 64 targets and 256 changes
per event, and cuts a change field name to 256 UTF-16 code units (measured after
trimming, among the indexed changes). Such an event is still accepted, and its
stored payload keeps everything sent; only the indexed copy is cut. Ingest now
says so: the answer has one coded warning per kind of cut
(`targets_truncated`, `changes_truncated`, `change_fields_truncated`) with
counts only, and the event carries `logbird.truncated.targets`,
`logbird.truncated.changes` or `logbird.truncated.changeFields`. From 0.4.1 on,
only Logbird writes those attributes: a producer value under
`logbird.truncated` is left out of the indexed attributes, and the payload keeps
it. Events stored before 0.4.1, or by an older server during the upgrade, carry
no Logbird count even when they were cut, and may hold a producer's own value
under these keys, so `attr.logbird.truncated.targets:*` can find such an event
too; compare the counts with the payload's `targets` and `changes`. An accepted
exact retry of such an older event can warn about the cut without adding a count.
The event drawer shows titles such as "Targets · 64 of 70". Attribute count,
attribute value size, attribute depth and description length are documented
but not flagged. To keep every target or change searchable, split a bulk
operation into several events under one `context.operationId`. The new
[limits page](docs/limits.md) lists the per-event and per-request limits and
what happens past each, and the contracts package exports `EVENT_LIMITS`,
`REQUEST_LIMITS`, `TRUNCATED_ATTRIBUTES` and `INGEST_WARNING_CODES`. (#400)

**Scoped read.** The `actor_email` mask now also covers the impersonator, in
search, event detail, facets, CSV and JSONL exports, viewer tokens and masked
webhooks. `impersonator.email` shows as a pseudonym. Impersonator pseudonyms are
keyed by role, so they do not match the actor pseudonym of the same address. An
impersonator name that carries an address shows as a pseudonym too. A name
carries an address when it contains `@` (or `＠` or `﹫`), equals the email, or
is 511 or more UTF-16 code units long. Pseudonyms stay linkable within a role.
The mask does not cover addresses in other fields (descriptions, executor,
tenant or target names, ids, other attributes), or an address spelled without
`@`, such as `rita%40example.org`. (#396)

**TypeScript SDK.** Client redaction takes `addKeys` (literal substrings, ASCII
case ignored), `paths` (exact locations) and `keepPaths` (exemptions), with a
fixed precedence documented in the SDK README. `readAuditEvent` returns one
event with its parents, child count, operation size and original payload; it
returns `null` for any 404 (an unknown id, or an event outside the caller's
scope), so `null` does not prove that the event does not exist; the payload is
`null` under a field mask, and
on a runtime without `JSON.rawJSON` a payload number a double cannot keep fails
with `read_inexact_number`. `iterateAuditTrail` reads every page of a trail and
fails with a `LogbirdError` if the window the server reports differs from the
one asked for (it may only move a bound onto the store limits) or a later page
or row leaves it. A
completed pass is not a snapshot: an event stored during the pass with a
timestamp behind your position, or before `from`, is not returned, and a
relative time in `q` moves with each request. To pick up late arrivals, read
again later over a window that covers when they can have occurred, with
`receivedAt:>=` an absolute time well before the last `receivedAt` you saw,
the same on every page, and skip ids you already have. Receipt times are not a
strict sequence, and a recovered event can keep a receipt time earlier than
your overlap, so treat such a pass as best effort. A pass keeps
every yielded id in memory. Trails take `order: 'asc' | 'desc'`, and pages
expose `range`. The client exposes `droppedByReason` and
`possiblyStoredDropsByReason`, `onDrop` details,
`track(event, { preserveId: true })`, `LogbirdError` codes and `onWarning`
codes. The SDK does not surface the server's ingest warnings yet.
(#393, #394, #398, #402, #403)

**.NET SDK.** `RedactionOptions.AddPaths` and `KeepPaths` use the TypeScript
path syntax and precedence. Invalid paths throw when the client is constructed,
naming the option and entry index. The read client adds `EventPage.Range` and
`FacetResult.Range` (`EventRange`, `null` from servers older than 0.4.1),
`StoredChange.BeforeKind` and `AfterKind`, and the facet fields
`changes.before`, `changes.after`, `impersonator.name` and `impersonator.id`.
`ExportAsync` does not expose the range headers. (#397, #398, #401, #404)

**Release packages.** Each GitHub Release, starting with 0.4.1, attaches the
TypeScript packages built at its own version: `logbird-sdk-X.Y.Z.tgz`,
`logbird-hono-X.Y.Z.tgz`, `logbird-vue-X.Y.Z.tgz`, `logbird-nuxt-X.Y.Z.tgz`,
`logbird-tanstack-start-X.Y.Z.tgz` and `SHA256SUMS`. Install them as described
in [Install the SDK](docs/integrating-a-backend.md#install-the-sdk). The Vue,
Nuxt and TanStack Start tarballs are type-checked, but no tested install recipe
exists for them yet. The console's install snippet still shows the
source-checkout command. The `0.4` and `latest` image tags now move only after
the GitHub Release exists, and never back to an older release. (#395)

### Breaking changes in 0.4.1

Each item says what changed, who is affected and what to change.

**TypeScript SDK and integrations**

- **Redaction is on by default.** The client replaces values under common
  secret keys (passwords, secrets, tokens, OTPs, API keys, authorization,
  cookies, credentials, private keys) in every event, including events from the
  framework adapters, `createAudit` and `jobAudit`. It runs after `beforeSend`
  and before the 256 KiB size check. The default pattern matches any part of a
  key, so it also matches keys such as `tokenCount` and `secretary`. Identifier
  fields are kept, but an event whose protected identifier serializes to an
  object or array is refused. Affected: anyone whose events carry such keys they
  want stored, and anyone whose `beforeSend` hook is the only redaction policy.
  To keep the old behaviour, pass `redaction: false`. Otherwise set your policy:
  `addKeys` adds literal substrings (`name` also matches `username`), an
  anchored `keys` pattern such as `/^token$/` matches whole keys but replaces
  the default pattern (include any default names you still need in it),
  `paths` forces exact locations and `keepPaths` exempts them. An invalid path
  throws `redaction_options_invalid` when the client is constructed; fix it
  before deploying. Send identifiers as strings or numbers. A value already replaced by
  `beforeSend` cannot be restored by `keepPaths`. (#393)
- **Options are read once, at construction.** The client copies every
  supported option, including inherited ones, when it is created. Changing the
  options object later (for example `enabled`, or a callback) has no effect.
  Affected: code that mutates the options after construction. Create a new
  client when those options must change. (#394)
- **`flush()` covers what was queued at the call.** It covers events queued or
  already sending when it is called, and settles independently of later
  captures. It resolves when those events are acknowledged or reported as
  drops. After retry exhaustion it rejects and keeps the unresolved events
  queued, within `maxQueueSize` and the drop policy. A malformed or incomplete
  acknowledgement leaves events eligible for retry. An adapter capture whose
  resolvers are still running is not queued yet. Affected: code that treats a
  resolved `flush()` as covering events captured later or still preparing.
  Call `flush()` after the captures it should cover, await the adapter's
  `audit.pending()` first to include pending preparation, and handle the
  rejection. (#394)
- **`shutdown()` rejects on delivery failure, and the Hono adapter propagates
  it.** Shutdown closes capture at once and applies one `shutdownTimeoutMs`
  budget (default 10,000 ms, 0 to stop at once) to pending capture preparation,
  the active request, retries and the queued tail. On delivery failure or
  timeout it reports each remaining event as a `shutdown` drop, clears the queue
  and rejects. Hono `capture.shutdown()` now rejects the same way. Affected:
  every host that calls `shutdown()`. Await it in the host lifecycle and catch
  its rejection, for the client and for `capture.shutdown()`. (#394)
- **Drop accounting.** `onDrop(event, details)` gets `details.reason`,
  `mayBeStored`, and a safe rejection code or HTTP status when available;
  one-argument callbacks still work. `dropped` counts every drop: queue
  evictions, server rejections, permanent HTTP failures, size, depth and
  serialization refusals, a failed `beforeSend`, hook filters and shutdown
  refusals. `droppedByReason` splits it by `queue_full`, `rejected`,
  `http_error`, `too_large`, `input_too_large`, `input_too_deep`, `invalid`,
  `before_send_failed`, `redaction_failed`, `filtered`, `diagnostic_reentry`
  and `shutdown`. `possiblyStoredDropsByReason` keeps the uncertain subset even
  when a notification is skipped. A `track()` called synchronously inside a
  client diagnostic callback (`onDrop`, `onError`, `onWarning`) is refused and
  counted as `diagnostic_reentry`, even with free queue capacity; capture from
  such a callback asynchronously or through another client. Diagnostic
  callbacks now run asynchronously after the queue changes; their failures count in `failedNotifications`, and
  notifications are skipped and counted in `skippedNotifications` while 1024 are
  outstanding or after 1024 in one event-loop turn. Queued drops carry the full
  event; refusals before enqueue carry only bounded id and action fields.
  Hono and job captures reserve queue capacity while their resolvers run, and a
  newer capture cannot evict a reservation. Affected: alerting on `dropped`, and
  code that expects `onDrop` or `onError` to run synchronously or to always
  receive a replayable event. Alert on the reasons you care about. Replay from
  your own outbox: when `mayBeStored` is true, reuse the original id, timestamp
  and content. Keep drop snapshots out of logs. (#394, #402)
- **Authenticated requests never follow redirects.** Ingest and read requests
  use manual redirect handling. Ingest counts a redirect as an `http_error`
  drop with `ingest_redirect`, and a read rejects with `read_redirect`. In a
  browser, an opaque redirect is treated as a transport failure and the batch
  is kept for retry. Affected: an `endpoint` that redirects (for example
  `http` to `https`, or an old host name). Set `endpoint` to the origin that
  serves the console and `/v1`. (#402)
- **Diagnostics are `LogbirdError` codes without server text.** Capture,
  delivery, resolver, read and redaction diagnostics are `LogbirdError`s with a
  stable `code` and safe `status` or `count` fields. Invalid read input is the
  exception: it throws a `TrailQueryError` (a `TypeError` with code
  `trail_query_invalid`; test with `isTrailQueryError`) before any request, for
  example `readAuditEvent(options, '.')`. They no longer carry
  server response text or the original thrown error. A promise returned from
  `beforeSend`, which must be synchronous, is refused. A throwing Hono
  automatic-capture skip hook counts as an `invalid` drop. Affected: code that
  matches error messages or original error types. Match on `error.code`. A read
  cancelled before dispatch rejects with the signal's own reason (whatever the
  caller passed to `abort()`); one cancelled after dispatch rejects with an
  `AbortError` with a fixed message. Check `signal.aborted` rather than the
  error type. (#394, #402)
- **Party warnings.** `onWarning` receives a `LogbirdWarning` with the code
  `party_id_normalization` and the field name when a party identifier or target
  type may be indexed differently (whitespace, length, lone surrogates), or when
  an event has more than 64 targets. The SDK still sends the values as supplied.
  Affected: `onWarning` handlers that expected text. Read `code` and the field
  name, and fix the identifier at the source if the indexed form matters. (#402)
- **Size and depth guards before hooks.** Before copying input or running
  `beforeSend` and redaction, the SDK refuses an event whose estimated JSON size
  exceeds 1 MiB (`input_too_large`), or whose metadata or a change value nests
  deeper than 1,000 levels (`input_too_deep`), with `mayBeStored: false`, even if
  `beforeSend` or redaction would have made it smaller. The estimate is a lower
  bound and is approximate near the limit, and the TypeScript and .NET SDKs
  estimate numbers differently. The 256 KiB limit on the serialized event is
  unchanged (`too_large`). Affected: producers that capture large, deeply nested
  or accessor-backed objects. Trim or split the input and flatten deep metadata
  and change values before calling capture, and convert accessors to plain
  values. (#402)
- **Response caps and read budget.** Ingest acknowledgements are capped at
  4 MiB and read pages at 64 MiB; oversized and unused bodies are cancelled.
  An oversized acknowledgement keeps the events queued, and a flush that
  exhausts its retries rejects with `response_too_large`. A read has a
  30-second budget (`read_timeout`) and validates the page and its rows. While
  four cancelled or abandoned requests are still cleaning up, new dispatch is
  refused (`ingest_requests_outstanding`, `read_requests_outstanding`).
  Affected: callers that read very large pages or start many reads at once.
  Lower `limit` and bound your own read concurrency. (#394, #402)
- **Node timers no longer keep the process alive.** Background batching,
  request and backoff timers are unreferenced on Node. Affected: scripts that
  relied on the SDK to keep the process running until delivery. Await
  `flush()` or `shutdown()` before exit. (#394)
- **Adapter event ids.** Hono and job capture generate an id for a blank one,
  and send the id that `audit()` returned even if `beforeSend` changes it.
  Affected: hooks that rewrite `id` in adapter captures. Set the id before
  capture instead. Direct `track()` keeps a hook's id unless you pass
  `{ preserveId: true }`. (#394)
- **Trails must name their time window.** `trailQuery` throws a
  `TrailQueryError` for a trail without `range` or `range.from`, and
  `TrailQuery.range` is required in the types. Affected: every trail read
  without `range.from`, which silently read at most the last 24 hours. Per entry
  point:
  - `trailQuery`, Vue `useAuditTrail` and the TanStack Start helpers: pass
    `range: { from }` (`to` defaults to now), or
    `range: SERVER_DEFAULT_RANGE` to read the server's default window on
    purpose.
  - `readAuditTrail` takes a search query with top-level `q`, `from` and `to`,
    not a trail, and drops any other field, so a `range` passed to it directly
    is ignored and the read covers only the default window. Pass
    `readAuditTrail(options, trailQuery({ tenant, range: { from } }))`, or
    `readAuditTrail(options, { q, from })`.
  - `iterateAuditTrail` does not accept `SERVER_DEFAULT_RANGE`: pass
    `range: { from }` with `Z` or an offset (or a `Date`). Against a server
    older than 0.4.1, which does not report its window, also pass `to`.
  - Nuxt `useAuditTrail`: a trail with a selector needs `range.from` (or
    `SERVER_DEFAULT_RANGE`). An empty trail, `useAuditTrail({})`, still works;
    its window is the `authorize()` hook's choice. Build the hook's query with
    `trailQuery({ …, range: { from } })`; a hand-built `{ q }` without `from`
    reads only the server's last 24 hours. (#403)

**API and query language**

- **An unknown `changes.*` key is refused.** Any `changes` key other than
  `changes.field`, `changes.before` and `changes.after` (for example
  `changes.to`, `changes` alone, `_exists_:changes.x`, or `Changes.field` in
  another letter case) fails the whole query with 422 `invalid_query`, reason
  `unknown_field`, including inside `OR` or `NOT`. This applies to search,
  facet `q`, export and suggestions; as a facet `field` or `by` such a key gets
  422 `validation_error`. A saved view with such a key shows the error when
  opened. A webhook endpoint whose stored filter has one is held, and create
  and edit refuse it. Before 0.4.1 such a key read an attribute of that literal
  name, so it matched events that carry a top-level dotted key such as
  `"changes.to"`, and nothing otherwise. Affected: saved views, webhook filters
  and API callers with such a term. Before upgrading, prefix the whole
  original field spelling with `attr.` (`attr.changes.to`, `attr.Changes.field`;
  the attribute lookup keeps letter case) if your events carry that literal
  attribute; remove it
  only if they do not, because removing a term can widen a filter. Then edit a
  held endpoint's filter to resume it. (#404)
- **Literal attributes named like the new fields.** `changes.before`,
  `changes.after`, `impersonator.name` and `impersonator.id` now read the
  event's columns. An attribute sent as a literal top-level dotted key with one
  of those names is reached only as `attr.changes.after` (and so on). Affected:
  saved views and webhook filters that read such an attribute; they now match
  the column, without an error. Rewrite those terms to `attr.<key>` before
  upgrading. (#404)
- **Ordered comparisons against `*` are refused.** `attempt:>*` or
  `actor:>*` used to mean presence, or always true on numbers. They now answer
  422 on every field. Open bounds inside ranges, such as `attempt:[2 TO *]`, are
  unchanged. Write `field:*` or `_exists_:field` for presence. (#404)

**Scoped read**

- **`actor_email` also masks the impersonator.** Masked keys, viewer tokens
  minted with the mask and masked webhook endpoints now pseudonymize
  `impersonator.email`, remove the attribute paths below it, and pseudonymize
  an impersonator name that carries an address. Literal dotted `actor.name` and
  `impersonator.name` attribute keys are removed. Filters on
  `impersonator.email`, a path below it, or those literal keys, and attribute
  facets on them (`field=attr.impersonator.email` or
  `field=attributes.impersonator.email`), answer 422 `invalid_query`, reason
  `not_allowed`; webhook create and edit refuse them. (The bare facet field
  `field=impersonator.email` is not a facet field and answers 422
  `validation_error`.) An `impersonator.name` filter reads a name that carries
  an address as an empty name, as `actor.name` already did. Affected:
  tenant-facing views and receivers that showed or filtered on the
  impersonator's address or such names. Filter by `impersonator` (the id)
  instead. Masked webhook endpoints are covered by the next item. (#396)
- **Masked attribute paths match in any ASCII letter case, with their
  children.** For all three masks (`ip`, `user_agent`, `actor_email`), keys such
  as `Context.IP`, `Actor.Email` or `impersonator.EMAIL.work` are treated like
  the masked path: removed (or, for `impersonator.email`, pseudonymized) and
  refused in filters and facets. Paths below a masked path, such as
  `context.ip.v4`, are removed and refused too. Only A to Z are folded.
  Affected: masked readers that saw such keys, and masked webhook endpoints
  whose stored filter names any newly covered field. Such an endpoint sends
  nothing and is held. Replace it rather than editing it, because an edit would
  reveal which pending events the old filter matched: before deleting it, note
  the replay boundary and then follow
  [the webhook settings](docs/self-hosting.md#webhook-endpoint-settings). Send
  addresses in `actor.email` or `impersonator.email`, and IPs and user agents in
  the context fields. (#396)
- **Name pseudonyms.** A name that carries an address now shows the pseudonym
  of the stored email whenever there is one (before, only when the name
  contained it), and names of 511 or more UTF-16 code units count as carrying an
  address. Affected: masked readers that compared name and email pseudonyms, or
  that showed very long names. Identify people by actor or impersonator id, not
  by comparing pseudonyms. (#396)

**.NET SDK**

- `Redactor.Redact(JsonObject)` refuses identifier values that are JSON
  objects or arrays. Pass scalar identifiers. (#397)
- `StoredChange` record equality now includes `BeforeKind` and `AfterKind`, so
  the same change read from an older and a newer server can compare unequal.
  Compare `Field`, `Before` and `After` when that matters. (#401)

### Self-hoster actions

Follow [Upgrades and backups](docs/self-hosting.md#upgrades-and-backups) to
stop writers and take matched backups. Pin `LOGBIRD_VERSION=0.4.1` after the
images publish. Run the migrate service before starting the new API and worker.

- **ClickHouse migration `012_change_value_kinds.sql`** adds the
  `changes_before_kind` and `changes_after_kind` columns to `events` with
  `ALTER TABLE … ADD COLUMN IF NOT EXISTS`. It runs with the normal migrate step.
  It changes metadata only: existing data parts stay in place, nothing is
  backfilled, and existing events read with unknown kinds. An older server can
  keep writing to the migrated table. The new API checks for the columns and
  stops with a startup error before listening if it cannot read them.
- There is no PostgreSQL migration.
- Upgrade every API and worker replica together, or drain the old ones, before
  relying on the impersonator mask: older replicas return and send the
  impersonator's email in clear to masked readers. Before rolling back to a
  release before 0.4.1, follow the rollback steps in
  [webhook endpoint settings](docs/self-hosting.md#webhook-endpoint-settings),
  which now include viewer tokens.
- Before upgrading, review saved views and webhook filters for the query
  changes above: unknown `changes.*` keys (prefix the original spelling with
  `attr.`, or remove the term), terms that read a literal attribute named `changes.before`,
  `changes.after`, `impersonator.name` or `impersonator.id` (rewrite to
  `attr.<key>`), and ordered comparisons against `*` (use `field:*` or
  `_exists_:field`). For masked webhook endpoints whose filter names a field a
  mask now covers: they are held after the upgrade. Before deleting one, note
  its replay boundary, then replace it, both as the webhook settings describe.
- If a producer sends its own attributes under `logbird.truncated`, move them
  to another key and update their queries; 0.4.1 no longer indexes them.
- If you follow the `0.4` or `latest` image tags, they now move only after the
  GitHub Release exists. Pin exact versions or digests for controlled upgrades.

### SDK users

- Neither SDK is on npm or nuget.org yet. Install the TypeScript packages from
  the GitHub Release tarballs as described in
  [Install the SDK](docs/integrating-a-backend.md#install-the-sdk); releases
  before 0.4.1 have no tarballs. `@logbird/sdk`, `@logbird/hono` and
  `@logbird/vue` need Node 20 or later, `@logbird/nuxt` `^20.19.0 || >=22.12.0`
  and `@logbird/tanstack-start` `>=22.12.0`; all are ES modules only. Build the
  .NET SDK from source as the [.NET guide](docs/sdk-dotnet.md#1-install)
  describes.
- Work through the [breaking changes](#breaking-changes-in-041) for the
  TypeScript SDK and integrations before upgrading them.
- Send change values as their JSON types so kinds are recorded.

### Known limits

- Change fields and change values are matched independently in filters (#410).
  Only the first 256 changes and 64 targets of an event are indexed.
- A trail pass, a paged read and an export are not snapshots.
- The SDK input size guard is an estimate, approximate near its boundary.
- Custom redaction patterns (`keys`, `changeFields`) follow each platform's
  regex engine. For example, `^label$` also matches `label` followed by a final
  line feed in .NET, and does not in JavaScript; use `^label(?![\s\S])` for a
  strict end in a shared pattern, or prefer `addKeys`.
- The TypeScript SDK does not surface ingest warnings, and the .NET
  `ExportAsync` does not expose the range headers.
- `oldestEventAt` is what search finds now, not proof of what existed, and a
  scope with rarely matching action prefixes makes `GET /v1/project` read more
  (#408).
- The `actor_email` mask covers the actor's and impersonator's email and name
  only, and does not recognise encoded addresses.
- Edge cases in TypeScript SDK delivery and transport are tracked in #399, and
  console history follow-ups in #407.

## 0.4.0

Tagged on 26 November 2026 but never published: the release workflow stopped
before any image tag or GitHub Release was created. Use 0.4.1, which contains the
same changes.

## 0.3.0

### Highlights

- Logbird delivers signed webhooks for matching audit events. Project owners and admins can manage endpoints, rotate signing secrets, send test pings, inspect delivery attempts and resend completed deliveries.
- The .NET SDK can mint viewer tokens, query facets and stream exports for scoped reads.
- Scoped reads with the `actor_email` mask now protect addresses recorded in actor names across event results, facets and search.

### Changes

**Webhooks.** The worker discovers matching events and delivers signed payloads.
Endpoints support filters, tenant and record scopes, and field masks. The console
shows delivery history and explains when an endpoint needs filter, scope or cursor
review. Copy the signing secret when you create or rotate it. Receivers should verify
the signature against the raw request body and deduplicate by `webhook-id`, which
stays the same on retries and resends. In webhook filters, relative times are based
on each event's arrival, and regexes use RE2. See the
[webhook guide](docs/self-hosting.md#webhook-endpoint-settings). (#179, #248, #255, #343)

Each endpoint has a delivery window, which defaults to seven days and can be
set to no limit. Events that arrive after the window stay stored and searchable.
Changing the window applies to discovery after the save. Already queued
deliveries, resends and test pings are unaffected. The console shows an approximate
late-arrival count for completed arrival hours, starting after the latest
window change or 30 days ago, whichever is later. (#359, #360)

**Console.** Explorer filters, chips and Query-to-SQL conversion preserve the
meaning of quoted fields, literals and negated groups. Jump to keeps the server's
result order, and the Explorer offers to retry an incomplete ID lookup or failed
date check. Record history opens from its link. The overview shows an empty state
before the first event, and Fields reports target coverage. First-event examples
explain how to run the source SDK and how to check whether ingest rejected an event.
Members who follow a project link from another workspace can switch to it from the
project page. (#276, #281, #283, #290, #324, #335, #340, #346, #372, #379, #381)

Members can leave a workspace from its settings after confirming. The last
owner must make another member an owner before leaving. A removed member sees
a one-time notice, and an invitee without a name is prompted to enter one.
Workspace deletion through the auth API is disabled because it could leave
events behind. (#375)

**SDK breaking changes.**

- **Inbound correlation.** TypeScript `createAudit` and the Hono, Nuxt and
  TanStack Start integrations ignore inbound `x-logbird-operation` and
  `x-request-id` by default. Enable `useOperationHeader` and
  `useRequestIdHeader` only behind a trusted ingress that sets or sanitizes
  those headers. Explicit correlation IDs on events and resolver results still
  take precedence. ASP.NET Core callers have the same opt-ins through
  `LogbirdRequestOptions.UseOperationHeader` and `UseRequestIdHeader`.
  (#350, #342)
- **Redaction.** Both SDKs keep event and party identifiers. Matching a party
  redacts its other fields. Transform identifiers before redaction if they
  need pseudonyms, for example with TypeScript's `beforeSend`. TypeScript
  `redact()` returns the JSON form of the event and rejects cycles. .NET code
  that inspected `RedactionOptions.Keys` for names registered through
  `AddKeys` should read `AddedKeys`. Review custom patterns against both
  regex engines if you share redaction rules. (#345)
- **Read helpers.** TypeScript `trailQuery` refuses missing selectors, invalid
  selector values and malformed queries that could widen a read. Pass a target,
  actor, tenant or valid query. For a deliberately project-wide read, pass
  `q: 'timestamp:*'`. The `readAuditTrail` helper requires a non-blank `q`. Use
  `isTrailQueryError` to identify invalid inputs. Bind a Vue fetcher once if
  its method uses `this`. These helpers require Logbird 0.2.0 or later. (#311)
- **.NET public API.** Rename `GetAsync` calls on `LogbirdReadClient` to
  `GetEventAsync`. Replace counter construction or deconstruction with
  property reads, and return `default(LogbirdStats)` for a zero snapshot in
  test doubles. Use `AuditCarrier.ToJson()`, `ToJsonUtf8Bytes()` and
  `FromJson(...)` instead of `AuditCarrierJsonContext`, which is now internal.
  If you need an HTTP proxy, supply a trusted transport explicitly. (#309, #332)

**.NET.** The read client now supports viewer tokens, facets and streamed CSV or
JSONL exports, including JSONL evidence. Read results expose read-only
collections. Drop reports include `MayBeStored` for callers reconciling ambiguous
delivery outcomes. The [SDK guide](docs/sdk-dotnet.md) explains shutdown and
notification limits. NuGet publication requires separate maintainer enablement.
(#262, #295, #308, #326, #332, #342, #349, #367)

**Scoped read.** The `actor_email` mask now pseudonymizes addresses stored in
actor names in event results and facet values, groups and labels. The address
is excluded from actor-name filters and free-text matching on that field.
Pseudonyms are stable within a project. If a reader can cause a chosen address
to be recorded and link its pseudonym to other events, omit actor fields from
what that reader can see. (#361, #371)

**Marketing site.** The site adds use-case pages for customer-facing audit logs
and support investigations. Console captures open full size, and the developer
examples include outcome and description. The optional site deploys separately.
(#266, #282, #289, #291, #376)

### Self-hoster actions

Follow [Upgrades and backups](docs/self-hosting.md#upgrades-and-backups) to
stop writers and take matched backups. Pin `LOGBIRD_VERSION=0.3.0` after the
images publish. Run the migrate service before starting the new API and worker.
If their environments are managed separately, give both roles the same
`WEBHOOK_SECRET_KEY` or the same `BETTER_AUTH_SECRET` for a derived key, and
align `WEBHOOKS_ALLOW_HTTP`. Give the worker the existing SMTP settings,
`MAIL_FROM` and `APP_URL` for disable notices.

Existing enabled endpoints with an empty filter can start delivering at the
original rollout time in UTC. Older events are not backfilled. Confirm stored
non-empty filters in Project settings and resolve any scope or cursor holds
before delivery resumes. Follow the
[webhook upgrade and recovery instructions](docs/self-hosting.md#webhook-delivery-on-upgrade)
for held endpoints or a missed delivery interval.

PostgreSQL takes the locks below during migration. `ACCESS EXCLUSIVE` blocks
reads and writes. `SHARE` and `SHARE ROW EXCLUSIVE` block ordinary writes.

| PostgreSQL migration | Additive or data change | Locks |
| --- | --- | --- |
| `20261122140000_webhook_deliveries` | Additive. Adds rollout cursors, delivery, attempt and notice tables, and indexes. | `ACCESS EXCLUSIVE` on `WebhookEndpoint`. Indexes are built without `CONCURRENTLY`. |
| `20261122150000_webhook_rollout_utc` | Beyond additive. Changes defaults to UTC, adds a warning timestamp and repairs untouched rollout cursors. | `ACCESS EXCLUSIVE` on `WebhookEndpoint`, `WebhookDelivery` and `WebhookDisableNotice`. The repair updates matching rows. |
| `20261122160000_webhook_repair_original_cursor` | Data-only repair of remaining original rollout cursors. | `ROW EXCLUSIVE` on `WebhookEndpoint` and row locks on updated endpoints. |
| `20261122170000_webhook_delivery_occurrence` | Beyond additive. Adds a nullable webhook ID and replaces the delivery uniqueness index with one that includes arrival time. | `ACCESS EXCLUSIVE` on `WebhookDelivery`. The replacement index is built without `CONCURRENTLY`. |
| `20261122180000_webhook_scope_mask_cursor_review` | Additive. Adds field masks and a cursor review flag. | `ACCESS EXCLUSIVE` on `WebhookEndpoint`. |
| `20261122190000_webhook_reconciliation` | Additive. Adds a scope review flag and a verified cursor floor. | `ACCESS EXCLUSIVE` on `WebhookEndpoint`. |
| `20261122200000_webhook_filter_review` | Additive schema with a data backfill. Adds review columns and flags existing non-empty filters for review. | `ACCESS EXCLUSIVE` on `WebhookEndpoint`. The backfill updates matching rows. |
| `20261122210000_webhook_scan_attempted_at` | Additive. Adds the attempt timestamp and its scheduling index. | `ACCESS EXCLUSIVE` for the new column and `SHARE` for the non-concurrent index build on `WebhookEndpoint`. |
| `20261123100000_webhook_filter_review_reason` | Additive. Adds a nullable reason for a filter hold. | `ACCESS EXCLUSIVE` on `WebhookEndpoint`. |
| `20261123120000_webhook_claim_rotation` | Additive. Adds the per-project claim rotation table and its foreign key. | `SHARE ROW EXCLUSIVE` on `Project` and `WebhookClaimRotation` for the foreign key. |
| `20261124100000_webhook_delivery_window` | Additive. Adds window columns and a check constraint. Existing endpoints get seven days. | `ACCESS EXCLUSIVE` on `WebhookEndpoint`. PostgreSQL validates the new constraint against existing rows. |
| `20261124120000_member_keep_an_owner` | Additive schema. Adds functions and triggers that enforce the owner rule on future writes. Existing memberships are preserved. | `SHARE ROW EXCLUSIVE` on `member` when installing the triggers. The triggers also take a transaction advisory lock per workspace when deleting or updating an owner row. |

Workspaces that already have no owner keep working. The migration does not
assign owners. If a workspace later gains an owner, the triggers prevent removal
or demotion of its last owner.
Removing or demoting an owner must run under READ COMMITTED, PostgreSQL's
default and what Logbird uses. Under REPEATABLE READ or SERIALIZABLE the trigger
refuses it with SQLSTATE `LB410`, even when another owner remains. Scripts that
change owners at those isolation levels must switch to READ COMMITTED.

ClickHouse migration `011_events_lateness.sql` is additive. It uses DDL locks
to create the lateness rollup table and its materialized view, with no backfill
or mutation of existing events. Counts start when the view is created. A storage
failure, retried write or restore can make the count higher or lower than the
actual count.

## 0.2.1

### Highlights

- Jump to (Ctrl K) finds an entity by its id: the exact id leads the list, a record is found by its bare id (`article_27_2` for `article:article_27_2`), and "Search events for" runs the id query instead of free text.
- For a recognized entity ID entered as a single free-text term, the explorer's empty state offers the ID query. Otherwise, it offers "Search all time" when the all-time check finds matches outside the selected range.
- The console forwards `/pricing` and `/use-cases` to the marketing site when one is configured.

### Changes

**Entity search.** With `q`, the console's entity list
(`GET /api/projects/:projectId/entities`, for actors, tenants, executors and records) ranks
by match first, then by the chosen sort: the id exactly as typed, the same id in
another case, id prefix, name prefix, substring, then fuzzy. A record's bare id counts as
its id. One or two characters match only ids, a record's bare id and names that start with
them. `q` accepts up to 1,024 characters (was 200). Without `q` nothing changes. On a
project with 1.14 million records, the four lookups behind Jump to took 12 to 300 ms in our
measurement, down from 0.85 to 1.35 s. The order is described in
[docs/SPEC.md](docs/SPEC.md).

**Console.** Jump to opens an entity whose id is exactly the typed text, across actors,
tenants, executors and records. When "Search events for" finds no exact ID after a
complete lookup, it opens the explorer with the query as typed. If the lookup fails or is
partial and finds no exact ID, it offers "Search as text". While new entity suggestions
load, previous suggestions that still match the input remain visible and dimmed. Record
pages say "Every event for this record since ...".

**Marketing site.** The console's forwarding list gains `/pricing` and `/use-cases`.
`docker-compose.site.yml` and the site image accept an optional `WEB_CHECKOUT_URL`; leaving
it unset changes nothing.

**.NET.** When `FlushAsync()` returns `true`, `Stats` already reflects the delivered,
rejected or dropped outcome of each event the flush covered. The `Logbird` meter reads
those counters from live clients when collected. An ASP.NET Core example (`examples/aspnetcore`) and a
[.NET guide](docs/sdk-dotnet.md) are added. The packages are not on nuget.org yet; the
release workflow has a NuGet job that stays off until a maintainer enables it.

### Upgrade and known limits

- Upgrading from 0.2.0 requires no new settings or database migrations. Follow
  [Upgrades and backups](docs/self-hosting.md#upgrades-and-backups) for v0.2.1 and pin
  `LOGBIRD_VERSION=0.2.1` when using published images. If you are upgrading from an
  earlier version, also follow the 0.2.0 breaking-change and migration notes. If you host
  the optional marketing site, deploy its matching revision separately to serve the new
  pages.
- The entity list is the console's own API; `/v1` callers see no change. Its cursor is now
  bound to whether the list was a search, so a console tab that was paging a search during
  the upgrade may need a reload.
- Two record pairs that join to the same text, such as type `catalog` with id `item:27` and
  type `catalog:item` with id `27`, share one row in the record directory, so their counts
  are merged there (#223). Their events are stored and searched separately.

## 0.2.0

### Highlights

- Show each customer only its own audit trail: tenant-scoped read keys and short-lived viewer tokens (15 minutes by default) read one tenant's (or one record's) events through search, event detail, counts grouped by a field and export. The server enforces the scope, and ClickHouse enforces the tenant as well when the restricted query user is configured.
- Stored events are exact: 64-bit ids and long decimals keep every digit, a record's history matches its type and id on the same target, and a slow total count no longer fails a search.
- Breaking for some saved queries and API filters: `record:` now selects one record (to search a custom attribute named `record`, write `attr.record:`), `\*` and `\r` are now escapes, and numeric attribute values are indexed under one spelling. Read the Breaking changes section of CHANGELOG.md for 0.2.0 before upgrading.

### Breaking changes

This is a minor release because of the query language and how numbers are indexed. The
default Compose installation needs no settings change. The reference for everything below
is the [query language](docs/query-language.md) and
[numbers and ids](docs/integrating-a-backend.md#numbers-and-ids).

- **`record:` now selects a record.** `record:<type>:<id>` matches one target with that
  type and id, and `record:*` matches any event with a target. A query that used `record:`
  for a custom attribute named `record` changes meaning, and a value that is neither a
  type and id nor `*` (for example `record:pending`) is rejected with 422. To keep
  searching that attribute, write `attr.record:pending`. This applies to `q` on
  `/v1/events`, `/v1/export` and `/v1/facets`, to saved views, and to the filter stored on a
  webhook endpoint (nothing is delivered in this release; review any endpoint filter that
  uses `record:`).
- **`\*` is a literal asterisk**, in quoted and unquoted values. `tenant:team\*` used to be
  a prefix search for ids starting with `team\`; it now matches the exact id `team*`.
- **`\r` in a quoted value is a carriage return**; `\\r` is a backslash followed by `r`.
- **Numbers have one indexed spelling.** A numeric attribute value or id is indexed as one
  canonical text of its exact value, so events sent with `1e-7` are indexed as `0.0000001`.
  A saved filter written with another spelling of the number can miss events stored from
  this release on; write the canonical spelling.

### Changes

**Scoped read access.** A `scoped-read` key carries a scope (`tenantId`, optionally one
target, action prefixes and a field mask). `POST /v1/viewer-tokens` mints a token for a
browser, valid 15 minutes by default (60 to 3,600 seconds). `/v1/events`,
`/v1/events/:id`, `/v1/facets` and `/v1/export` apply the scope outside the caller's
query. `/v1/facets` groups by one or two fields; `record` and fields hidden by the scope's
mask cannot be grouped. Keys can expire; rolling a key keeps its scope and, unless a new
one is given, its expiry. See [scoped read access](docs/scoped-read-access.md) and
[security](docs/security.md).

**Exact numbers.** Numbers a double cannot hold are stored, returned and exported with
their exact digits, and numeric entity ids are indexed, so integer primary keys work as
sent. A number is indexed as one canonical text of its value: its plain decimal in the
usual case (`42`, `42.0` and `4.2e1` are all `42`), scientific notation for very large or
very small values, and not at all when neither fits the index (254 characters for an id,
2,044 for an attribute value); the stored event keeps it either way. Equality on a number
is exact; `>` and `<` compare at double precision. Send `occurredAt` as ISO-8601 or
integer epoch milliseconds. The rules are in
[numbers and ids](docs/integrating-a-backend.md#numbers-and-ids).

**Record histories.** Record pages, the Record facet and the read helper in the TypeScript
SDK use `record:<type>:<id>`. A saved view that filters `target:` and `target.type:`
separately still opens exactly as saved. For some query shapes the console adds a note
that the view can include other records, and, when the pair can be rewritten as a single
`record:` term, an "Open exact version" button. Which shapes get the note is specified in
the [query language](docs/query-language.md); a view without a note is not thereby exact.

**Search totals.** A slow count no longer fails a search. The count has a one-second
budget; when it runs out, the rows are returned with `totalExact: false` and `total` as a
lower bound. When the console cannot show an exact total it shows a lower bound ("≥ N", or
"10,000+" at the cap).

**Ingest.** A request over 1,000 events or 5 MiB is still refused as a whole with 413.
Inside those limits, an event over 256 KB is rejected on its own (`invalid_event`) and the
rest of its batch is stored. A console test event completes only the "first event" setup
step; sources beginning with `logbird-` are reserved for events Logbird generates.
Events sent through the console's origin by a client that sent neither `X-Logbird-SDK` nor
a User-Agent were labelled "via node"; new events like that now show "via HTTP". Events
stored earlier keep their label.

**Arrival-time index.** Migration 010 adds a min/max index on `received_at`. The live view
uses it today to skip parts of a project's history whose arrival time misses the requested
range; webhook delivery and alerts will use it when they ship. In the one large historical
import that was measured it gave no gain; see
[self-hosting](docs/self-hosting.md).

**Console.** Record, actor, tenant and executor pages lead with the complete history,
newest first. Every time names its zone, with one switch between local time and UTC. The
event drawer lists up to five of the events an event caused, with a link to all of them;
unknown events and operations say so. Members, invite links and workspace activity move to
Workspace settings. Overview drill-downs open exactly what their widgets show, and data
from a previous project or entity is never shown as current.

**.NET.** The `Logbird` and `Logbird.AspNetCore` packages are in the repository
(`sdks/dotnet`). They are not published to NuGet yet.

### Upgrade and known limits

- **Upgrade order.** Follow [Upgrades and backups](docs/self-hosting.md#upgrades-and-backups),
  which stops the console, API and worker for the matched backup, with `LOGBIRD_VERSION`
  set to `0.2.0` before pulling. The `0.2.0` migrate image applies two additive PostgreSQL
  migrations (new columns on `ApiKey`, and a trigger, `ApiKey_roll_fence`, that refuses a
  replacement key that drops its predecessor's scope or expiry; no data changes) and
  ClickHouse migration 010. The migration starts building the index and does not wait for
  it: the build continues in the background, needs no extra downtime, and reads stay
  correct meanwhile. Check `system.mutations` in the Logbird database for progress.
- **Restricted query user.** The Compose and Coolify stacks re-provision it automatically
  (the migrate image runs `create-query-user` before the server starts). Source
  installations run `pnpm --filter @logbird/clickhouse create-query-user` once after
  upgrading, in a quiet moment, and restart the server; it is idempotent and keeps
  credentials. Until then the query builders remain the only layer that enforces a scope's
  tenant.
- **Rollback and mixed versions.** Keys with a scope or an expiry have a longer secret
  that releases before 0.2.0 reject, so after a rollback they stop working instead of
  reading the whole project. An older server ignores a requested expiry and returns a
  permanent key: after creating or rolling a key, compare the returned kind, scope and
  expiry with what you asked for, and revoke the key if they differ. Rolling a scoped or
  expiring key on an older server fails at the database trigger and creates nothing.
- **Retries across the upgrade.** A retry, after the upgrade, of an event first stored
  before it that contains a number a double cannot hold can answer
  `duplicate_id_conflict`, because its stored digits were rounded. Events stored before
  this release keep their rounded values, and their numeric entity ids stay unindexed.
- **New per-event rejections.** An event over 256 KB, and an event nested more than 1,000
  levels deep that holds a number a double cannot keep, are each rejected as
  `invalid_event`; the other events in the batch are stored.
- **Scoped reads.** One tenant per scope. A scope names stored ids. String ids are still
  trimmed at ingest, so an id sent with surrounding whitespace is its trimmed id. A
  numeric id is stored as the canonical text of its value, so a tenant sent as the number
  `42` and one sent as the string `"42"` are the same tenant and the same scope, while the
  string `"42.0"` is a different one; for very large or very small numbers the canonical
  text is scientific notation, and a string holding the expanded digits is a different
  tenant. Events stored before this release whose tenant id was a number are not visible
  to any scope (a numeric actor or target id does not hide an event from a tenant-only
  scope), and older events match a target scope only for the targets indexed when they
  were ingested. With the restricted query user, a scoped read runs under that user's
  limits (10 seconds, 5,000,000 rows read and 1 GiB per query), so a very large tenant
  over a wide range can hit them, and a scoped export takes both of the workspace's export
  slots. Revoking a key reaches its viewer tokens within 30 seconds. Rotating
  `BETTER_AUTH_SECRET` invalidates viewer tokens.
- **Webhooks.** Endpoints can still be created and rotated, but nothing is delivered in
  this release.
- **New optional settings.** `VIEWER_READ_RATE_LIMIT_PER_MINUTE` (300) and
  `VIEWER_TOKEN_MINT_RATE_LIMIT_PER_MINUTE` (600).

## 0.1.3

### Highlights

- The first published release that carries the 0.1.2 changes. 0.1.2 was tagged, but its server, worker and migrate images were never published and it has no GitHub Release; upgrade from 0.1.1 straight to 0.1.3 with the [upgrade notes](https://github.com/joodlab/logbird/blob/v0.1.3/CHANGELOG.md#013).
- Release images for arm64 are now built on native runners, and a published version is checked to contain both linux/amd64 and linux/arm64 before the `latest` and `0.1` tags move to it.

### Changes

The application is the same as 0.1.2; see that section for what changed since
0.1.1. The release workflow builds each platform on its own native runner instead
of emulating arm64, where client generation failed on the Node 26 base image.
Pull requests that touch Dockerfiles, Compose files or the image workflows now
build the four release images for arm64 as well, so a break on one platform is
caught before a tag.

### Upgrade and known limits

- Follow the 0.1.2 upgrade notes below, with `LOGBIRD_VERSION` set to `0.1.3`. The
  four additive migrations listed there are applied by the `0.1.3` migrate image.
- Don't use `0.1.2`: `ghcr.io/joodlab/logbird-app:0.1.2` exists, but the server,
  worker and migrate images for that version do not, so a 0.1.2 stack can't start.
  If you pulled `logbird-app:latest` or `logbird-app:0.1` on 22 November 2026, pull
  again.
- The runtime images use Node 26. Installing an optional native accelerator for
  the queue's message encoding logs an error on arm64 during the image build and
  then succeeds; the worker images built for both platforms in pull-request checks pass an encoding round trip.

## 0.1.2

Tagged on 22 November 2026 but never published: only the console image was built.
Use 0.1.3, which contains the same application changes.

### Highlights

- One event the event store can't parse no longer fails its whole batch: healthy events are stored and each bad one is listed in `rejected`, and the TypeScript SDK resends only the events that are still unsettled.
- Manage up to 10 webhook endpoints per project through the API, with validated receiver URLs, filters and rotatable signing secrets, and sign or verify Standard Webhooks with the SDK. This release does not deliver webhooks yet.
- Upkeep runs on its own: expired sessions, sign-in codes and invitations are purged hourly, ingest stays fast after a large receipt backlog drains, and a delete that ClickHouse skips during overlapping purges is retried.

### Changes

Ingest isolates events ClickHouse rejects at parse time and answers `202` with
per-index rejections instead of a whole-batch `422`. Clients that resend only
unsettled events send `Logbird-Retry: subset`; SDK 0.1.2 does. Lone surrogates in
searchable fields are repaired, and attribute keys that aren't valid Unicode are
rejected before insert.

Ingest receipts use compare-and-set settlement, receipt seeks stay on their index,
and the worker rebuilds a bloated receipt primary key online and cancels the
rebuild on shutdown. A failed ingest repair no longer triggers two full rollup
rebuilds, `/readyz` counts the projects fenced by one, and every receipt conflict is a
retryable 503.

The website deletes contact and early-access submissions after the privacy
policy's retention period and is English only. The sign-in screen links your terms
and privacy policy when `LOGBIRD_TERMS_URL` and `LOGBIRD_PRIVACY_URL` are set (or
the console forwards a marketing site). Console controls and sections no longer
shift when their state changes.

### Upgrade and known limits

This is a patch release: the default Compose installation upgrades without any
change to its settings. Two less common setups need a setting checked first; both
are listed under "Check before upgrading".

- **Upgrade order.** Follow [Upgrades and backups](docs/self-hosting.md#upgrades-and-backups):
  stop `app`, `server` and `worker`, take the matched backups, select this release,
  set `LOGBIRD_VERSION` to `0.1.2` (the Compose default), then
  `docker compose pull` and `docker compose up -d --no-build`. The `0.1.2` migrate
  image applies four additive migrations before the new services start: indexes on
  `RetentionRun`, `session`, `verification` and `invitation`, and the webhook
  endpoint tables. Setting the version first matters: an older migrate image doesn't
  contain these migrations.
- **Check before upgrading.**
  - A proxy between Logbird and ClickHouse must allow more than 30 seconds without
    bytes (if you raised `CLICKHOUSE_MAINTENANCE_MAX_EXECUTION_SECONDS`, more than the budget divided by 20, rounded up to a whole second).
    Long maintenance statements now send a progress header every 30 seconds instead
    of every 10, so a shorter idle timeout cuts them. The default Compose stack has
    no such proxy.
  - The marketing site container (`docker-compose.site.yml`, not a release image)
    now defaults `SMTP_PORT` to `587`. If it relied on the old implicit `1025`, set
    `SMTP_PORT=1025`.
  - The same site container deletes submissions older than its retention period
    about ten minutes after it first starts, then every six hours. To keep a
    different period, set `WEB_FORM_RETENTION_MONTHS` (a build variable, default
    24) before upgrading. New submissions go to `<WAITLIST_FILE>.d/`; keep backing
    up the whole `/data` volume. On the Cloudflare build, records written before
    this release have no expiry and must be deleted by hand; see
    [Form submissions](docs/coolify.md#form-submissions).
- **Worker requirements.** The worker's `DATABASE_URL` must be a direct,
  session-mode connection (not a transaction pooler), PostgreSQL `track_activities`
  must stay on, and the worker's role should own `IngestReceipt` (or have
  `MAINTAIN` on PostgreSQL 17+) for the automatic index rebuild; without it the
  rebuild is skipped and logged, and nothing else changes. Pause the worker during
  a manual `REINDEX CONCURRENTLY` on that table.
- **Ingest settings.** Ingest pins its ClickHouse insert settings per query. Don't
  add server constraints on them: ClickHouse then rejects the insert and ingest
  answers `503 ingest_unavailable`. Allow the `Logbird-Retry` request header through
  any proxy that strips headers.
- **Webhooks.** Endpoints can be created and rotated, but nothing is delivered. If
  you later change `BETTER_AUTH_SECRET` without a stable `WEBHOOK_SECRET_KEY`,
  rotate endpoint secrets.
- **Parse isolation.** It handles about five leading bad events per attempt. A
  client that doesn't send `Logbird-Retry: subset` gets the events that isolation
  left unchecked rejected in a terminal `202` (resend them individually) when every
  other event in the batch is settled; if another event is still ambiguous, held or
  unavailable, the answer is a retryable `503` and those events stay retryable. See
  [ingest identity](docs/ingest-identity.md).
- **Restores.** The ClickHouse restore cutover gate has new mandatory steps: a
  `data_version` check, and blocking log checks for incomplete or unverified
  deletes and stale event-index pointers. Follow the complete gate in
  [self-hosting](docs/self-hosting.md) before cutting over a restored database.

## 0.1.1

### Highlights

- Serve the Logbird website on the console's origin: set `LOGBIRD_SITE_URL` and signed-out visitors get the site while signed-in users keep the console; self-hosted installs are unchanged.
- Generate release notes with changelogithub, with a Breaking changes section and a strict human-only contributor list that never credits AI agents or bots.
- Publish a privacy policy and terms of service for Logbird Cloud's early access; the access form links them and accepts privacy requests.

### Changes

The console can forward the marketing site's pages, assets and signed-out visits
to `/` to a private site container (`docker-compose.site.yml`); API, sign-in,
invitation and session paths keep their existing handling, and the site keeps
its own per-page security headers. The site lists published GitHub releases on
`/changelog`, pins the self-host quickstart to the latest release's images, and
stays noindex until its publisher name, privacy contact, security mailbox and
contact mailbox are configured (`apps/web/src/lib/release.ts`).

Release notes are built from Conventional Commit titles by changelogithub behind
a policy wrapper: git parses co-author trailers, identities pass through
`.mailmap`, and AI agents, bots and automation accounts are excluded even when
GitHub reports them as users.

### Upgrade and known limits

- No migrations. Self-hosters update `LOGBIRD_VERSION` to `0.1.1` (the Compose
  default) and redeploy; leave `LOGBIRD_SITE_URL` empty.
- The marketing site image is not a release artifact; the hosted instance builds it
  from `docker-compose.site.yml` (see [Coolify](docs/coolify.md)).
- Privacy gaps are tracked and disclosed: expired sessions and codes aren't purged on
  a schedule (#129), account deletion and personal-data export are by request (#130),
  workspace activity has no shorter retention than 10 years (#131), and form
  submissions are deleted manually (#132).

## 0.1.0

### Highlights

- Capture activity with the event ingest API and TypeScript SDK, including batching, retries and immutable event IDs.
- Search and follow live events in the console, inspect actors and targets, export results, and enforce project retention.
- Self-host with Compose or Coolify using versioned images, SMTP sign-in and restricted signups for your team.

### First public release

Logbird is an MIT-licensed activity-history platform for developers and operators.
Create workspaces and projects, invite teammates, issue ingest/read keys, and send
application events through the HTTP API or SDK. The console provides a query
language, guarded SQL, saved views, live tail, entity directories and streamed
exports. A worker enforces per-project retention and records maintenance receipts.

The self-host stack includes PostgreSQL, ClickHouse and Redis, with separate app,
API, worker and migration images. It supports Compose and Coolify, SMTP with
required STARTTLS, and optional domain/invitation-based signup restrictions.
The public origin also serves the read-only API reference.

### Upgrade and known limits

- This is the first versioned public release. Earlier source installations must
  follow the [namespace and immutable-ID migration guidance](docs/self-hosting.md#upgrades-and-backups),
  preserve existing secrets, and take matched backups before upgrading.
- Failed retention receipts trigger an aggregate rebuild on the next successful
  run; inspect worker receipts and allow time proportional to retained history.
- Packaged restore/upgrade, migration cancellation and live Coolify recovery
  acceptance remain tracked in [#77](https://github.com/joodlab/logbird/issues/77)
  and [#88](https://github.com/joodlab/logbird/issues/88). Image builds alone do
  not establish those operational guarantees.
