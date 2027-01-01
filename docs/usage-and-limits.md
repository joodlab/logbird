# Workspace usage and monthly limits

Logbird counts what each workspace stores and reads, and shows it to the workspace's owners. It limits nothing unless
the server's operator sets a limit. An operator can also give sets of limits a name ([plans](#plans)). There are no
prices, subscriptions or payments in this feature.

Owners can open **Workspace settings**, choose **General** and select a month under **Usage**.
The API contract is in `packages/contracts/src/usage.ts`.

## Read usage

`GET /api/workspace/usage?month=2026-12` answers for the active workspace. Only its owners can call it. `month` is a UTC
calendar month and defaults to the current one.

Every figure says how far it can be trusted:

| `basis` | Meaning |
| --- | --- |
| `measured` | Counted exactly. |
| `at_least` | Counted, but some may be missing. |
| `estimated` | Derived, not counted. |
| `unknown` | No evidence. The value is `null`, never 0. |

| Figure | What it is | Basis |
| --- | --- | --- |
| `events` | Events stored and confirmed, by the UTC day Logbird received them, per workspace and project | `measured`; `at_least` for the month in which counting began in a workspace that already existed; `unknown` before |
| `unsettledEvents` | Events in flight or awaiting recovery | Exact at that moment |
| `queries` | Requests that read a project's events: console, read keys and viewer tokens, including failed ones | `at_least` |
| `refused` | Events and queries refused by a monthly limit, and requests refused by the [per-minute limits](limits.md#rate-limits) | `at_least` |
| `storage` | Bytes on disk now: each project's share, by rows, of the compressed parts it shares with others. Leaves out indexes, rollups and backups. | `estimated`, or `unknown` when ClickHouse does not answer |

`meteredSince` is when this server began to count: the moment the migration ran.

### What counts as one event

A database trigger counts an event in the statement that confirms its receipt. The count and the confirmation commit
together, so:

- a retry, a duplicate id and a rejected event add nothing, also after the ten-minute receipt cache expired;
- an event whose request crashed after the write is counted once, when recovery finds it;
- servers of the previous version are counted too during a rolling upgrade or after a rollback.

Expired events and deleted projects stay in the count of their month. A deleted project has a `null` name. Logbird's own
workspace activity is not counted, and neither are the worker's reads for webhooks and alerts.

Each server holds its request counts in memory and writes them every 5 seconds, to the UTC month the requests were made
in, by that server's clock. These figures are `at_least` because some counts can be lost, but none is added twice:

- A write that fails is tried again until it succeeds. A server that stops first loses everything it held: usually a few
  seconds, but all counts since the writes began to fail during an outage. An orderly stop tries once more.
- When only the answer to a write is lost, those counts are dropped, because repeating them could count them twice.
- Counts for a workspace that was deleted meanwhile are dropped.

`usage.request_counts_failed` in the server log reports both kinds of failure.

## Set a limit

Limits apply per workspace and UTC calendar month. Set a default for every workspace on the API servers:

| Variable | Default | Effect |
| --- | --- | --- |
| `WORKSPACE_MONTHLY_EVENT_LIMIT` | unset: unlimited | New events a workspace may store per month |
| `WORKSPACE_MONTHLY_QUERY_LIMIT` | unset: unlimited | Queries a workspace may run per month |

Give one workspace its own limits, which replace both defaults, and its plan if it has one:

```sh
node --env-file=.env --import tsx scripts/workspace-limits.ts WORKSPACE_ID
node --env-file=.env --import tsx scripts/workspace-limits.ts WORKSPACE_ID --events 100000 --queries unlimited
node --env-file=.env --import tsx scripts/workspace-limits.ts WORKSPACE_ID --clear
```

A change applies to requests that start after it. Requests already in progress are not held to a new limit. Queries made
earlier in the month count toward it. Those another server still holds in memory are added when it writes them, normally
within 5 seconds, so the month can end that far above a limit set in the middle of it.

A change is recorded in the workspace's activity as `organization.limits_updated`, without the figures, because every
member can read the activity. The command prints the figures before and after. Owners can see their limits but not change
them.

## Plans

A plan is a name for a pair of limits, so an operator can give the same limits to many workspaces. Plans are off, and
Logbird ships none. To use them, set both variables on the API servers and restart them:

```sh
WORKSPACE_PLANS_ENABLED=true
WORKSPACE_PLANS=[{"id":"example","monthlyEvents":100000,"monthlyQueries":null}]
```

- State both limits: `null` is unlimited. An id has up to 63 lowercase letters, digits, `-` and `_`.
- The server does not start with a plan it cannot read, a repeated id or any other key, such as a price.
- While the flag is off, `WORKSPACE_PLANS` and every assignment are ignored. With an empty list there are no plans.

Assign a plan with the same variables set, or take it away:

```sh
node --env-file=.env --import tsx scripts/workspace-limits.ts WORKSPACE_ID --plan example
node --env-file=.env --import tsx scripts/workspace-limits.ts WORKSPACE_ID --plan none
```

The limits in force are the workspace's own, else its plan's, else the server defaults. `limits.*.source` says which.
**A plan removed from `WORKSPACE_PLANS` stops limiting its workspaces:** they fall back to the server defaults, which are
unlimited unless you set them. Assign another plan first. While plans are on, a server that starts logs
`usage.plan_not_configured` with the number of workspaces this applies to. Treat it as an alert.

Owners see the id and limits of their own plan as `plan` in the usage answer. Nobody sees the other plans, and a refused
request names the limit but not the plan. A plan says nothing about a subscription, and Logbird contacts no payment
provider.

## At the limit

Logbird answers 429 `quota_exceeded` with `limit`, `used`, `requested` and `resetsAt` in `details`.

- **A batch is refused whole, before anything in it is stored or acknowledged.** Logbird never drops an event it
  acknowledged. Sending an acknowledged batch again still succeeds.
- `Retry-After` is at most one hour, because an operator can raise a limit at any time. It is 5 seconds when only events
  still in flight take the room.
- The SDKs treat this 429 like any other: they retry, then report the failure. Their in-memory queue is bounded, so a
  long refusal loses events at the producer. A producer that cannot lose events needs an outbox.
- The limit is exact across API servers and projects. Claims of one limited workspace run one at a time for the few
  statements they need, each holding a database connection while it waits (5 seconds at most). A workspace without a
  limit takes no such lock. Once the stored events alone reach the limit, a batch with new events is refused before it
  claims anything, so a producer that keeps retrying costs the other workspaces less.
- Loading sample data needs room for all 2,000 new samples, also when it replaces old ones. Without it, the old samples
  stay as they are.
- Settings, usage and other pages that do not read events keep working at the query limit.
- In a [support case](support-cases.md), a lookup, a search, related evidence and each summary count as one query each,
  however many reads they need. Opening, changing, sharing and resolving a case do not count, so a case can be finished at
  the limit. Someone who may not open the case is not charged.
- A [workspace export](workspace-export.md) counts as one query, however many projects it contains.
- Exporting an approved evidence request counts as one query. At the limit it is refused and the approval stays valid.

If Postgres is unavailable, ingest and reads already answer a retryable error, so nothing passes a limit uncounted. If a
limit cannot be checked in time, ingest answers 503 `ingest_unavailable` and a query 503 `usage_unavailable`. The
per-minute limits are separate and still fail open when Redis is unavailable.

## Before relying on limits

- In the month counting began, a limit sees only the events counted since then.
- Restoring Postgres from a backup also restores its counts. Events stored after the backup are missing from them.
- The limits count events, not bytes. Event size and retention are limited [separately](limits.md).

## Evidence

2026-12-23 and 24, local Postgres, ClickHouse and Redis with fictional workspaces. The tests are
`apps/server/src/usage.integration.test.ts`.

| Requirement (#96, #66) | Result |
| --- | --- |
| Count confirmed events once under retries | 40 events sent to two servers at once, then retried, also after the receipts were gone, and one new event sent among duplicates and invalid ones: 41 counted, equal to ClickHouse per UTC day |
| Reconcile crashes | A write whose request died is counted once by recovery. One that never landed is not counted until its retry stores it. |
| Exact limit under crossing requests | 12 racing batches of 5, two servers, two projects, limit 25: 25 stored and counted, 7 batches refused. Without the lock the same test stores 50. |
| Query limit | 15 racing queries, limit 6: 6 answered. The console is refused too, a neighbouring workspace is not. |
| Limit set after queries were made | 4 unwritten queries, then limit 6 and 8 racing queries: 2 answered |
| Request counts written late | Counts from before midnight, written after two failures in the next month, stay in their month and use none of the new limit. A lost commit answer does not count twice. |
| Outage policy | While the limit could not be checked: 503, nothing stored, the retry accepted |
| Owner access | Owner 200; admin and member 403 |
| Plans off, the default (#98) | The same answer with and without an assigned plan. No limit, and the assignment is not read. |
| Plans on, with fictional plans | The assigned plan's limits hold for events and queries. Only its owner sees it. Unassigned or unconfigured: nothing shown. Every connection made went to local services (`apps/server/src/usage-plans.integration.test.ts`). |

Cost on a developer machine: about 8 ms more to confirm a 1,000-event batch, not measurable for small ones. With 12
parallel senders, a limited workspace and its neighbour were as fast as without a limit. This is not a capacity test.

2027-01-02, same kind of services: a batch at a spent limit is refused while another claim holds the lock, and writes no
receipt. A refused replacement keeps the old sample data. Two separate API processes stopped racing senders of two projects
at exactly 5,000 events and 50 queries of a fictional plan ([capacity and quota acceptance](capacity-acceptance.md)).

Not done: a [run on the hosted deployment](capacity-acceptance.md#what-only-the-hosted-deployment-can-show), and choosing
Cloud limits and plans. Plan names, prices and payment need the owner's separate decision.
