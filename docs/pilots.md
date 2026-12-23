# Synthetic pilots

Six fictional products show what Logbird can answer. Each has a fixed chain of 9 to 11 events with a question, two
tenants that reuse a record ID, several roles, failed and repeated attempts, and exact expected counts.

| Pilot | Question |
| --- | --- |
| `cms` | Who changed Harbor's cancellation policy, and why was its article late to publish? |
| `publishing` | Which correction ran, who published it, and which channel lagged? |
| `accounting` | Why did an approved invoice post late, and who reopened the period? |
| `crm` | Why was a contact emailed after withdrawing consent, and who exported contacts? |
| `agent` | Did the agent act within what a person approved, and was the refund sent twice? |
| `hospitality` | Why was a guest charged after cancelling, and was it corrected? |

Every person, company and record is invented.

## Run them

Set up the local services and the root `.env` as [CONTRIBUTING.md](../CONTRIBUTING.md) describes, and keep at least 5 GiB
of memory free. Then run:

```sh
pnpm pilots                                   # all six, about two and a half minutes
pnpm pilots --pilot cms                       # one pilot
pnpm pilots --report .tmp/pilots.json         # also write the evidence as JSON
```

The runner refuses services that are not on this machine. It creates its own Postgres database, ClickHouse database and
Redis prefix, starts one API process on a free port from 4720 to 4729, and removes all of it at the end. Projects,
servers and databases it did not create stay as they are.

If the process is killed, the cleanup does not run. The first output line names the scratch namespace, which is also the
name of both databases and the Redis prefix.

## Use the scenarios in a page

`@logbird/pilots` runs in a browser. It has no runtime dependencies, reads no environment variables and holds no keys.

```ts
import { answerPilot, causalTree, historyFromPilot, PILOTS, pilotEvents, viewerHistory } from '@logbird/pilots';

const scenario = PILOTS[0];
const history = pilotEvents(scenario).map(historyFromPilot);
const visible = viewerHistory(scenario.viewers[1], history);
const answer = answerPilot(scenario, visible);
const tree = causalTree(visible);
```

- `pilotEvents(scenario, run?)` returns the events to send. The default run is fixed, so a page shows the same history
  every time. Pass a `runId` and `baseTime` to get separate event IDs.
- `historyFromPilot` and `historyFromStored` turn a scenario event or an event read from Logbird into the same
  `HistoryEvent`. That shape leaves out email, IP address, user agent, unlisted attributes and the original payload.
- `viewerHistory(viewer, history)` applies one role's access. `viewer.sees` lists the event numbers to expect.
- `causalTree(history)` links events by their recorded parent only. A parent outside the view is reported in
  `hiddenParentId`.
- `countPilot(scenario, history)` returns counts in the shape of `scenario.expected`.
- `answerPilot(scenario, history)` returns claims and uncertainties, each citing event IDs. A claim is `recorded`, or
  `inferred` when it joins events that no recorded parent links. A part of the question without evidence becomes an
  uncertainty, never "nothing happened". The function ignores descriptions, so text planted in one cannot change the answer.

`viewerHistory` in a page is a demonstration, not access control. The server has to decide what a real reader gets.

## Show history when viewing and exporting are separate

A viewer token can also export its scope. If your product lets someone view a history but not export it, do not give their
browser a token. Read through your own server instead, as
[`examples/pilots/src/history.server.ts`](../examples/pilots/src/history.server.ts) does:

1. It checks the signed-in person's access on every request, so removing access takes effect at once.
2. It mints a 60-second masked token for that person's scope and reads with it. Logbird then enforces the tenant, record
   and action limits as well.
3. It returns `HistoryEvent` fields only. The read key and the token stay on the server.
4. It refuses an export unless the person has that permission.
5. It answers an outage with `503 history_unavailable`, never with an empty list.

The session lookup in the example is a header, for tests only. Use your application's own session.

## What a run checks

For every pilot, against the real API and stores:

- acknowledged events, exact counts, a repeated send, and a reused ID with other content
- causes, attempts and operation sizes, and the answer computed from stored events
- each role's view, answer and export, and refusals for another tenant's event ID, query and cursor
- masks, the capture key's refused reads, and an evidence export against the SHA-256, bytes and rows in its receipt
- an outage: the business change stays, the event waits in the host's outbox and is stored once afterwards
- signed webhooks, each event once
- project deletion, with a neighboring project unchanged

One search covers Postgres, ClickHouse, exports, webhooks, the API log and Redis for content that capture must
withhold. Each pilot also has its own cases, such as a website that moves between tenants, a campaign past 64
targets, a self-approved refund and a fee at two properties in different time zones.

A run does not cover:

- the ClickHouse row policy for scoped reads, because the restricted query user has no grants on a scratch database
- the worker process and its queues: the runner calls the worker's webhook code directly and allows a local receiver
- hourly retention, browsers or any user interface

The events show what an application reported. They do not replace a ledger, a payment provider's record or proof of
delivery.
