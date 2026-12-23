# SDK comparison

What the TypeScript, .NET and Python SDKs in this repository do, and where they differ. Every SDK sends the same event to
the same API, so one project can receive events from all of them.

The Python column was tested as described [below](#how-this-was-checked). The TypeScript and .NET columns come from the
source and READMEs at the same commit. **No** means that the SDK has no such feature, not that the API cannot do it.

## Requirements

| | TypeScript | .NET | Python |
| --- | --- | --- | --- |
| Runtime | Node 20 and newer | .NET 8 and newer, .NET Framework 4.8 | Python 3.11 and newer |
| Install | [README](../packages/sdk/README.md#install) | [README](../sdks/dotnet/README.md#install) | From a checkout. Not on PyPI. [README](../sdks/python/README.md#install) |
| Web frameworks | Hono, Nuxt, TanStack Start | ASP.NET Core | Django, FastAPI |
| Database libraries | Prisma extension that records committed writes | Change lists from EF Core values | Outbox for Django and SQLAlchemy, change lists for both |

## Record events

| | TypeScript | .NET | Python |
| --- | --- | --- | --- |
| Queue in memory, send in the background | Yes | Yes | Yes |
| Default batch, interval, retries, queue | 100, 1 s, 5, 10,000 | 100, 1 s, 5, 10,000 | 100, 1 s, 5, 10,000 |
| Retry only the open events of a partly settled request | Yes | Yes | Yes |
| Same id and content on every retry | Yes | Yes | Yes |
| Reports each dropped event and whether it may be stored | Yes | Yes | Yes |
| Outbox in the business transaction | No. Write your own table | No. Write your own table | Yes, on PostgreSQL |
| Compare two versions of a record | `changesBetween` | `AuditChanges.Between` | `changes_between` |
| Continue a request in a background job | `jobAudit` | `AuditCarrier` | `Audit.from_carrier` |
| Add fields to all later events of a request | `audit.set` | [Scopes](../sdks/dotnet/src/Logbird.AspNetCore/README.md#set-context-for-a-request-or-job) | No |
| One event per HTTP request | Yes | Yes | No |
| Country from a trusted edge's headers | Yes | Yes | No |
| Catalogue of allowed actions | Yes | Yes | No |

## Redact

All three run [the same cases](../sdks/dotnet/tests/Logbird.Tests/Fixtures/redaction-parity.json) for key names, paths
and value detectors.

| | TypeScript | .NET | Python |
| --- | --- | --- | --- |
| Secrets in keys and text, on by default | Yes | Yes | Yes |
| Email, phone, IBAN and IPv4, off by default | Yes | Yes | Yes |
| Custom paths, keys and patterns | Yes | Yes | Yes |
| Redacts before anything is stored in an outbox | No outbox | No outbox | Yes |

## Read

| | TypeScript | .NET | Python |
| --- | --- | --- | --- |
| Search, read every page, one event, how far back history goes | Yes | Yes | Yes |
| Create a viewer token | In `@logbird/embed/server` | Yes | Yes |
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
| `record` and `commit` on a change | Not in the type | No | Yes |
| A failed `flush` | Rejects | Returns `false` | Raises |
| Free query text together with a tenant selector | Joined | Joined | Not offered. Use `reader.scoped` to limit a tenant |
| Search without a start time | A trail refuses it unless you ask for the last 24 hours | Reads the last 24 hours | `start` is required |

## Server versions

| Feature | Server |
| --- | --- |
| `record` and `commit` on changes | Up to 0.6.1, kept in the original event only. They are not in search results |
| Everything else in the Python column | Tested with the server at the commit of this page |

## How this was checked

For Python, `sdks/python/tests` contains these checks:

- The shared redaction cases and trail queries of the other SDKs give the same results.
- The events of the TypeScript comparison file, sent through Python, parse to the same JSON.
- A running Logbird server accepted those events from TypeScript text and again from Python, without an id conflict.
- That server settled one request with stored, repeated, conflicting and invalid events, and each got its own outcome.
- That server limited scoped tokens to their tenant and record, also for a query that named another tenant.
- Both example apps stored events in PostgreSQL, sent them to that server and read them back.
- Rollbacks, crashes after sending, expired leases, several workers and outages ran against PostgreSQL.

Versions tested, all with PostgreSQL 18.6:

| Python | Django | FastAPI | SQLAlchemy | psycopg |
| --- | --- | --- | --- | --- |
| 3.14.7 | 6.1.4 | 0.168.4 | 2.1.10 | 3.3.11 |
| 3.11.18 | 5.2.20 | 0.168.4 | 2.0.59 | 3.3.11 |

The runs with a Logbird server used the first row. Both rows ran on Windows. The core client, without the framework and
database tests, also ran on Linux with Python 3.14.4, including a process that forks.
