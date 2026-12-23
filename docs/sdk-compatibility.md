# SDK comparison

What the TypeScript, .NET and Python SDKs do in the source of the next release, and where they differ. Every SDK sends
the same event to the same API, so one project can receive events from all of them.

The published packages do less than this page describes. See [what you can install](#what-you-can-install) first. **No**
means that the SDK has no such feature, not that the API cannot do it. [Evidence](#evidence) says what was tested and
what was only read in the source.

## What you can install

Checked on 2026-12-23. **Pack** means that you build the package file yourself from a checkout.

| Package | Published | Pack | Use from source |
| --- | --- | --- | --- |
| `@logbird/sdk`, `hono`, `vue`, `nuxt`, `tanstack-start` | 0.6.0 on npm and in the GitHub Release | Yes | Yes |
| `@logbird/prisma` | 0.6.0 in the GitHub Release. Not on npm | Yes | Yes |
| `@logbird/outbox`, `@logbird/embed` | No | Yes | Yes |
| `Logbird`, `Logbird.AspNetCore` | No. Not on nuget.org | Yes | Yes |
| `Logbird.EntityFrameworkCore` | No | No, the project turns packing off | Yes |
| Python `logbird` | No | Yes | Yes |

- **There is no `logbird` on PyPI.** `pip install logbird` finds nothing. If a package with that name appears there, do
  not install it unless this page says that it is ours.
- npm packages: `node scripts/npm-release-assets.mjs pack <folder>` builds all of them. Install packages from one build
  together, as in [Install from tarballs](integrating-a-backend.md#install-from-tarballs).
- .NET: `dotnet pack`, or a project reference as in the [README](../sdks/dotnet/README.md#install).
- Python: `python -m build sdks/python`, or install the folder as in the [README](../sdks/python/README.md#install).

The version number does not tell you what a checkout can do. The source has said 0.6.1 since before some of these
features existed, and 0.6.1 is not published. These are not in the published 0.6.0:

- `@logbird/outbox` and `@logbird/sdk/delivery`
- `record` and `commit` on a change, and `changeTerm`
- Ingest warnings from the server in `onWarning`

## Requirements

| | TypeScript | .NET | Python |
| --- | --- | --- | --- |
| Runtime | Node 20 and newer | .NET 8 and newer, .NET Framework 4.8 | Python 3.11 and newer |
| Web frameworks | Hono, Nuxt, TanStack Start. Examples to copy for Next.js and NestJS | ASP.NET Core | Django, FastAPI |
| Records database writes by itself | Prisma 6 and 7, delivered from memory | No | No |
| Change lists from a database library | From the Prisma extension | EF Core values | Django models, SQLAlchemy models |

## Record events

| | TypeScript | .NET | Python |
| --- | --- | --- | --- |
| Queue in memory, send in the background | Yes | Yes | Yes |
| Default batch, interval, retries, queue | 100, 1 s, 5, 10,000 | 100, 1 s, 5, 10,000 | 100, 1 s, 5, 10,000 |
| Retry only the open events of a partly settled request | Yes | Yes | Yes |
| Same id and content on every retry | Yes | Yes | Yes |
| Reports each dropped event and whether it may be stored | Yes | Yes | Yes |
| Outbox in the business transaction | Yes, [on PostgreSQL](#outboxes) | Yes, [on PostgreSQL](#outboxes) | Yes, [on PostgreSQL](#outboxes) |
| State the `record` and `commit` of each change | Yes | Yes | Yes |
| Compare two versions of a record | `changesBetween` | `AuditChanges.Between` | `changes_between` |
| Continue a request in a background job | `jobAudit` | `AuditCarrier` | `Audit.from_carrier` |
| Add fields to all later events of a request | `audit.set` | [Scopes](../sdks/dotnet/src/Logbird.AspNetCore/README.md#set-context-for-a-request-or-job) | No |
| One event per HTTP request | Yes | Yes | No |
| Country from a trusted edge's headers | Yes | Yes | No |
| Catalogue of allowed actions | Yes | Yes | No |

## Outboxes

All three store the exact text of the event in your transaction and send that text on every attempt.

| | TypeScript | .NET | Python |
| --- | --- | --- | --- |
| Package | `@logbird/outbox` | `Logbird.EntityFrameworkCore` | `logbird`, with an extra |
| Database access | node-postgres, Prisma 6 and 7 | EF Core 8 and newer with Npgsql | Django, SQLAlchemy 2 with psycopg 3 |
| Worker | `drain`, or a BullMQ worker | `DrainAsync`, or a hosted service | `drain`, `run`, or `manage.py logbird_outbox` |
| A crashed worker's events are free after | 60 seconds | 60 seconds | 90 seconds |
| Backlog | `logbird.capture-health.v1` report | The same report | Counts and the oldest age from `stats` |
| Close a rejected event | `dismiss`, `correct` | `DismissAsync`, `CorrectAsync` | `resolve` |
| Send a settled event again, compare with stored history | `requeue`, `reconcile` | `RequeueAsync`, `ReconcileAsync` | No |
| Adds the actor and tenant of the request | `transactionAudit` | From `IAuditLog.Carrier()`, by hand | `audit.event` |
| Adds the transaction id as `commit` | `transactionAudit` | No | No |

### One table for TypeScript and Python

Both use the same table, so services in both languages can share one. Tests store events with one, send them with the
other, and check every row of this list in both directions:

- The table, constraints and indexes are identical, whichever SDK creates it.
- Every attempt sends the stored text, also when one SDK retries what the other one tried.
- A rolled-back event never exists, and secrets are redacted before either one stores a row.
- An event leased by one is not sent by the other. Two workers at once sent 60 events once each.
- Delivered, rejected and open events of a partly settled request mean the same to both.
- A Logbird server stored one event after both had sent it, and `reconcile` found it equal to the row.

Keep these in mind:

- A row does not name its project. Every worker on the table needs the same endpoint and ingest key.
- Store each event from one language only. The same id from both is accepted only when the text is identical. Python
  writes `1.0` and `1e-07` where JavaScript writes `1` and `1e-7`, and the second one then fails with `id_conflict`.
- Create the table from one side. For Django, `manage.py migrate logbird --fake` skips a table that already exists.
- With Python alone you cannot requeue or reconcile. The TypeScript outbox does both for rows that Python stored.

The .NET outbox declares the same columns, indexes and constraints. It has not been run on one table with Python.

## Redact

All three run [the same cases](../sdks/dotnet/tests/Logbird.Tests/Fixtures/redaction-parity.json) for key names, paths
and value detectors.

| | TypeScript | .NET | Python |
| --- | --- | --- | --- |
| Secrets in keys and text, on by default | Yes | Yes | Yes |
| Email, phone, IBAN and IPv4, off by default | Yes | Yes | Yes |
| Custom paths, keys and patterns | Yes | Yes | Yes |
| Redacts before anything is stored in an outbox | Yes | Yes | Yes |
| Keeps the ids inside `record` and `commit` | Yes | Yes | Yes |

## Read

| | TypeScript | .NET | Python |
| --- | --- | --- | --- |
| Search, read every page, one event, how far back history goes | Yes | Yes | Yes |
| Create a viewer token | In `@logbird/embed/server` | Yes | Yes |
| Build a search for a field and its value | `changeTerm` | `EventSearch.ChangeAfter`, `ChangeBefore` | No. Write `change.after:"status:sent"` |
| Facets | No | Yes | No |
| Export | No | Yes | No |
| Verify webhooks | Yes | Yes | No |

The [embedded history](../packages/embed/README.md) works with a token from any of them, because it only needs the
answer of `POST /v1/viewer-tokens`.

## Differences to know when you use several

An event keeps its identity across SDKs only when its content is the same after JSON parsing. This matters when you
replay an event from one SDK that another one sent.

| Input | TypeScript | .NET | Python |
| --- | --- | --- | --- |
| Event id that is not text | Replaced with a new id | Text by type | Event refused |
| Decimal type | None in the language | Number with every digit | Text, `"10.50"` |
| Integer above 2^53 | Rounded by the language | Every digit | Every digit |
| Time in `occurredAt` | `Date` or text | `DateTimeOffset` | `datetime` with a time zone, or text. Without a zone the event is refused |
| Maximum nesting | 1,000 levels | 1,000 levels | 100 levels |
| Longest change list from a comparison | 256, then cut with a warning | 256 by default, then cut with a warning | No limit. Logbird indexes the first 256 |
| Paths in `only` and `ignore` | `*` and `**` patterns | `*` and `**` patterns | Plain paths, including everything below |
| A failed `flush` | Rejects | Returns `false` | Raises |
| Free query text together with a tenant selector | Joined | Joined | Not offered. Use `reader.scoped` to limit a tenant |
| Search without a start time | A trail refuses it unless you ask for the last 24 hours | Reads the last 24 hours | `start` is required |

## What the server needs

| Feature | Server |
| --- | --- |
| Send `record` and `commit` on a change | Any. The original event keeps them |
| Get them back in search results | ClickHouse migration `014_change_attribution.sql`, and an API and worker that write its columns |
| Search `change.after:"status:sent"` | An API that reads the pair. That API does not start before migration 014 has run |

- Events stored before the migration have no `record` or `commit` in search results. Nothing is filled in later.
- A server without the pair search reads `change.after` as an attribute name. It finds nothing and gives no error.
- Look for the file in `packages/clickhouse/migrations` of the server's source. The version number does not tell you:
  0.6.1 exists with and without it.

Everything else in the Python column also ran against a server without migration 014.

## Evidence

### Read in the source

The TypeScript and .NET columns come from the source and READMEs, up to these commits. The commits are on branches of
their own until they are merged. Of these two columns, only the TypeScript outbox was also run with Python.

| Commit | What it shows | Look at |
| --- | --- | --- |
| `7154de15` | What 0.6.0 lacks, the packing of `@logbird/outbox` and `@logbird/embed`, migration 014 | `scripts/npm-release-assets.mjs`, `packages/clickhouse/migrations`, `CHANGELOG.md` |
| `f69ec2da` | The TypeScript outbox, `transactionAudit`, `record` and `commit` from Prisma, the Next.js and NestJS examples | `packages/integrations/outbox`, `packages/integrations/prisma`, `examples` |
| `7a7c636a` | The EF Core outbox, and that it is not packed | `sdks/dotnet/src/Logbird.EntityFrameworkCore` |
| `90c3f971` | How `record`, `commit` and masked values are read back | `packages/investigation` |

Published versions come from the npm, NuGet and PyPI indexes and the assets of the GitHub Release.

### Run

In `sdks/python/tests`:

- The shared redaction cases and trail queries of the other SDKs give the same results. This includes the cases for
  `record` and `commit` from `f69ec2da`.
- The events of the TypeScript comparison file, sent through Python, parse to the same JSON.
- `test_typescript_outbox.py` runs the outbox of `f69ec2da` and Python on one PostgreSQL table.
- `test_live.py` ran against a server from `7154de15`, with migration 014. It covers typed outcomes, scoped tokens, both
  example apps, a replay from TypeScript to Python, and `record`, `commit` and `change.after` in search.
- The same outbox tests passed against that server with the TypeScript outbox of `7154de15`.
- A server from `4d08dd8f`, without migration 014, kept `record` and `commit` in the original event only. The search for
  `change.after:"state:clean"` found nothing.
- Rollbacks, crashes after sending, expired leases, several workers and outages ran against PostgreSQL.

| System | Python | Django | FastAPI | SQLAlchemy | psycopg |
| --- | --- | --- | --- | --- | --- |
| Windows | 3.14.7 | 6.1.4 | 0.168.4 | 2.1.10 | 3.3.11 |
| Windows | 3.11.18 | 5.2.20 | 0.168.4 | 2.0.59 | 3.3.11 |
| Linux | 3.14.4 | 6.1.4 | 0.168.4 | 2.1.10 | 3.3.11 |

All with PostgreSQL 18.6. The tests with the TypeScript outbox and with a Logbird server ran on Windows with Python
3.14.7 only.
