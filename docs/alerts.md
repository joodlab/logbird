# Alerts

An alert rule watches one project. The worker evaluates every enabled rule once a minute, opens an incident when the
condition is met, and sends one message to the rule's email recipients and webhooks. Owners and admins manage rules.
Every member can read rules and incidents and acknowledge them.

Open **Alerts** in a project to review open alerts and delivery problems. Select a rule to see its history.
Owners and admins can choose **Create rule** to preview a condition and select email recipients or webhooks.

## Rule kinds

| `kind` | Fires when | Resolves when |
| --- | --- | --- |
| `match` | A new event matches `q`. | No new match for `quietMinutes` (default 15). |
| `threshold` | The matches in the last `windowMinutes` are above (`>`) or below (`<`) `value`. With `>`, `groupBy` counts per `actor`, `tenant`, `ip`, `target` or `source`. | Two evaluations in a row are back within the limit. |
| `spike` | The last `windowMinutes` hold at least `minCount` matches (default 10) and at least `factor` times (default 3) what the preceding `baselineMinutes` (default 1440) predict. | As for `threshold`. |
| `silence` | Nothing matched `q` for `silenceMinutes`. An empty `q` means any event. | The next match. |
| `capture_health` | A producer's outbox reports a problem, or its state is [unknown](#capture-health). | A fresh, readable report below `captureSeverity`. |

`q` is the [query language](query-language.md) with the rules of webhook filters: regexes are RE2, and `now` is the time
each event arrived.

```json
POST /api/projects/:projectId/alerts
{
  "name": "Failed sign-ins per person",
  "kind": "threshold",
  "q": "action:auth.sign_in outcome:failure",
  "windowMinutes": 10,
  "comparator": ">",
  "value": 5,
  "groupBy": "actor",
  "channels": { "emails": ["<user id>"], "webhookEndpointIds": ["<endpoint id>"] }
}
```

`GET .../alerts/preview` shows what a condition counts now, before you save it.

## What is counted

- Windows use the time events **arrived**, and end where every accepted event is known to be stored. That is about 15
  seconds ago, or earlier while an accepted event is still being written. An incident therefore opens 15 to 80 seconds
  after its cause.
- Events that occurred more than 24 hours before they arrived never count, so imports do not raise alerts.
- After the worker was down, `match`, `threshold` with `>` and `spike` also look at the minutes that were missed, up to
  24 hours per evaluation.

## Absence and uncertainty

A quiet period proves something only if Logbird would have seen the events. `silence`, `threshold` with `<` and
`capture_health` therefore do not open an incident while

- accepted events are still being written (evaluation is more than 2 minutes behind), or
- no API server was running. The rule then reports `evaluationError: ingest_unavailable`.

When evaluation resumes after more than 5 minutes, these rules watch one full window again before they decide. An
incident that is already open stays open while its state is unknown.

`state` tells you whether a rule can be relied on:

| `state` | Meaning |
| --- | --- |
| `ok` | Evaluated recently, not firing. |
| `firing` | At least one incident is open. |
| `unarmed` | It cannot decide yet: no first match (`silence` with `silenceArm: first_event`), not enough history (`spike`, `<`), no first report, or not enough observed time after an outage. |
| `evaluation_delayed` | Evaluation is behind or failing (`evaluationError`). The condition is unknown. |
| `disabled` | Not evaluated. |

Logbird cannot report its own failure: if the worker is down, no alert is sent. Monitor the installation from outside
([plan](alerts-status.md)).

## Incidents and messages

- A rule has at most one open incident, or one per group, at most 50 at once.
- All incidents that open in one evaluation go out in one message. A resolved message follows only if the firing
  message was sent.
- An incident records why nothing was sent: `muted`, `cooldown` (at most one message per rule and group in
  `cooldownMinutes`, default 15), `rate_limited` or `no_channel`. If it is still open when a reason other than `muted`
  ends, the message is sent then.
- Changing `q` or the condition, or disabling the rule, closes its open incidents and starts it over.
- `POST .../alerts/:ruleId/acknowledge` marks incidents as seen. The first acknowledgement is kept. It does not resolve
  or silence anything.
- Each incident carries up to 5 event ids and `evidenceUrl`, a console link to the events in the time they occurred.
- Resolved incidents and messages are kept for 90 days.

## Channels

**Email** goes to workspace members, by user id. Membership is checked again when a message is sent. Failed sends are
retried for 24 hours. A project sends at most `ALERT_EMAILS_PER_HOUR` (default 60). At the limit its recipients get one
notice, and webhooks go on. If the worker stops while SMTP is accepting a message, that message is repeated with the
same `Message-ID`.

**Webhooks** use the project's [webhook endpoints](self-hosting.md#webhook-endpoint-settings), with the same signature,
address checks, retries, log and automatic disable. The endpoint's `filterQuery` does not apply. `webhook-id` is stable
across retries: use it to drop duplicates. An endpoint restricted to a tenant or target is refused, because a
project-wide alert would tell that tenant about the others. This is checked again before each send.

```json
{
  "type": "logbird.alert.firing",
  "id": "<notification id>",
  "createdAt": "2026-12-23T12:00:20.000Z",
  "project": { "id": "...", "name": "Example shop" },
  "rule": { "id": "...", "name": "Failed sign-ins per person", "kind": "threshold", "q": "...", "condition": {} },
  "incidents": [{ "id": "...", "groupKey": "usr_42", "openValue": 7, "sampleEventIds": ["..."], "evidenceUrl": "..." }],
  "moreIncidents": 0
}
```

`type` is `logbird.alert.firing`, `.resolved` or `.test`. A message carries ids and counts. It never carries event
contents, but a group key can be an IP address or a user id.

If a channel stops working (`channelError`), the workspace's owners and admins get one email.
`POST .../alerts/:ruleId/test` sends a test message.

## Capture health

An application that writes events through an outbox can report how that outbox is doing. Send the unchanged
`logbird.capture-health.v1` report on a schedule, with an ingest key:

```http
POST /v1/capture-health
Authorization: Bearer <ingest key>
```

Logbird keeps the latest report per `source`, for at most 20 sources per project. It never treats a report it cannot
trust as healthy. The state of a source is `unknown` when

| `unknownReason` | Cause |
| --- | --- |
| `missing` | No report has arrived. |
| `unreadable` | The last report named its source but could not be read. It answers 422. |
| `stale` | The last report is older than `staleMinutes` (default 15), by the producer's clock or by arrival, whichever is older. |
| `no_data` | The outbox holds no event. That looks the same as capture that never ran. |

A `capture_health` rule opens an incident for each of these, and for a report at or above `captureSeverity`. A new rule
waits `staleMinutes` for the first report. A report that is older than the stored one is ignored (`accepted: false`).

## Dashboard

`GET .../alerts/overview` returns, at one point in time, the number of rules per state, open incidents, the state of
every capture source, and the health of each delivery channel. A channel is `delayed` when a message has been due for
more than 5 minutes, and `unknown` when there is no recent message to judge by. Webhook URLs are not included, because
members can read this.

## Settings

| Variable | Used by | Default | Effect |
| --- | --- | --- | --- |
| `ALERT_RULES_PER_PROJECT` | API server | `20` | Rules per project (1–200). |
| `ALERT_EMAILS_PER_HOUR` | Worker | `60` | Alert emails per project and hour (1–10,000). |

The worker needs the `SMTP_*`, `MAIL_FROM` and `APP_URL` settings of the API server.
