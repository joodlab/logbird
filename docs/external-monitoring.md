# External monitoring and the status page

`packages/monitor` checks a Logbird deployment from outside, alerts when a check keeps failing and again when it recovers,
and writes a static status page. It is for the operator of a deployment. It needs Node and nothing else: no install, no
database, no Logbird package. Run it on a host that shares nothing with the deployment, or an outage takes the monitor
down with it.

On 2027-01-02 a one-time check against the hosted deployment passed. Continuous monitoring, alert delivery and
public status hosting remain [open](#what-is-not-done).

## What it checks

| Check | Request | Fails when | Alerts after |
| --- | --- | --- | --- |
| `readiness` | `GET /readyz` | The API does not answer 200 `ok`, within 10 seconds. The reason names the store that is down. | 3 runs |
| `worker` | `GET /readyz?require=worker` | The [worker](worker-progress.md) is `late` or `unknown`, or the answer says nothing about it. | 2 runs |
| `ingest` | `POST /v1/events`, one fictional event | The event is not accepted. | 2 runs |
| `read` | `GET /v1/events/{id}` | The accepted event cannot be read within 30 seconds. | 2 runs |

`ingest` and `read` are the canary. They run only with the two canary keys; without them the status page says
"Not monitored", never "Operational".

A check that could not be evaluated is `unknown`: the worker while the API is not ready, the read after a refused event.
`unknown` never counts as a pass. It does not open an alert and does not resolve one.

An alert resolves after 2 passing runs in a row. While it is open it is sent again every 30 minutes. One outage sends one
alert: while readiness fails, the worker is not asked.

The thresholds are the proposed ones in [alerts](alerts-status.md#initial-alert-routing). They are constants in
`packages/monitor/src/config.ts`.

## Check a deployment now

This reads two public URLs and writes nothing, here or there:

```sh
node packages/monitor/src/cli.ts --base-url https://logbird.example --dry-run
```

```json
{"event":"check","check":"readiness","outcome":"ok","reason":"ok","ms":512}
{"event":"check","check":"worker","outcome":"ok","reason":"ok","ms":140}
{"event":"run","status":"ok","notMonitored":["ingest","read"],"openAlerts":[],"undeliveredAlerts":0,"exitCode":0}
```

The output is shortened here: a dry run also prints the status it would publish.

`--dry-run` sends no canary event, alert or heartbeat and writes no file, even when keys and receivers are configured.

## Run it on a separate host

1. Install Node 22.18 or later. Copy `packages/monitor/src` to the host, or fetch only that folder:

   ```sh
   git clone --depth 1 --filter=blob:none --sparse https://github.com/joodlab/logbird.git
   cd logbird && git sparse-checkout set packages/monitor
   ```

2. For the canary, create one project used for nothing else, such as `QA Cloud canary`, with the shortest retention, and
   one ingest key and one read key for it. Never use a customer's key. At one run every 30 seconds the canary stores 2,880
   small events a day until retention deletes them.

3. Put the secrets in a file only the monitor's user can read (`chmod 600`). Each one can also be `NAME_FILE`, the path of
   a file that holds the value. No secret is accepted as an argument, where other users of the host could read it.

   ```sh
   # /etc/logbird-monitor.env
   MONITOR_BASE_URL=https://logbird.example
   MONITOR_CANARY_INGEST_KEY=...
   MONITOR_CANARY_READ_KEY=...
   MONITOR_ALERT_WEBHOOK_URLS=https://primary.example/hook,https://backup.example/hook
   MONITOR_HEARTBEAT_URL=https://deadman.example/ping/...
   ```

4. Run it every 30 seconds as a service:

   ```ini
   # /etc/systemd/system/logbird-monitor.service
   [Service]
   User=logbird-monitor
   EnvironmentFile=/etc/logbird-monitor.env
   ExecStart=/usr/bin/node /opt/logbird/packages/monitor/src/cli.ts --interval 30 \
     --state /var/lib/logbird-monitor/state.json --status-dir /var/www/status --notices /etc/logbird-monitor/notices.json
   Restart=always
   StateDirectory=logbird-monitor

   [Install]
   WantedBy=multi-user.target
   ```

   Without `--interval` it runs once and exits, for cron or another scheduler. Cron starts at most once a minute, so
   readiness then alerts after 3 minutes, not 90 seconds. Two runs never share one state file: the second exits with 3.

All addresses must use https. Plain http is accepted for `localhost` only, so a key or a receiver address never crosses a
network in clear text. A redirect is a failure: the monitor does not follow it.

## Alerts

Every alert is printed as one JSON line (`alert.fired`, `alert.reminder`, `alert.resolved`). With
`MONITOR_ALERT_WEBHOOK_URLS`, it is also sent as a `POST` to every address, primary first:

```json
{
  "source": "logbird-monitor",
  "environment": "production",
  "id": "5b1f…",
  "dedupKey": "logbird/production/worker",
  "kind": "fired",
  "check": "worker",
  "priority": "P1",
  "title": "The Logbird worker is late",
  "reason": "worker_late",
  "since": "2027-01-02T10:01:00.000Z",
  "at": "2027-01-02T10:01:30.000Z",
  "consecutiveFailures": 2,
  "runbook": "docs/worker-progress.md#when-it-is-late"
}
```

`kind` is `fired`, `reminder` or `resolved`. `dedupKey` is the same for every message about one problem. `reason` is one
of a fixed set of codes: `timeout`, `unreachable`, `redirected`, `http_<status>`, `invalid_response`,
`dependency_down:<stores>`, `worker_late`, `worker_unknown`, `not_accepted`, `not_readable_in_time`.

- **Delivery.** An alert is delivered once any receiver answers 2xx. Each refusal is printed as `alert.delivery_failed`
  with the receiver's position. An alert no receiver accepted stays in the state file, is sent again on the next run, and
  the run exits with 4.
- **A monitor that stops cannot alert.** Set `MONITOR_HEARTBEAT_URL` to a dead man's switch on a third host. It is
  requested after every complete run, and not while an alert is undelivered, so its silence covers both.
- **What it needs from the receiver.** The body is this JSON and nothing else. A chat or paging service that wants its own
  format needs a relay in front of it.

Exit codes: 0 every check passed, 1 a check failed, 2 a check could not be evaluated, 3 a configuration, state or notices
problem, 4 an alert or heartbeat was not delivered.

## What is never in the output

The printed lines, the state file, the alerts and the status files are built from fixed fields. None contains a key, a
receiver or heartbeat address, a response body, a canary event id, an email address or a cookie. The status files do not
contain the deployment's address either. As a second guard, every configured secret is replaced with `[redacted]` in
every printed line and in the status files. The tests make the stand-in server return the keys in its error bodies and check
every output.

## The status page

`--status-dir` writes two files after every run:

- `status.json`: the state of each component, for your own page or tooling.
- `index.html`: one self-contained page, with no script, font or image from another address.

Serve that folder from a static host outside the deployment's failure domain and without a Logbird sign-in. Copying the
two files to object storage or any web server is enough. Which host is the owner's choice; nothing here selects or pays
for one.

| Component | Check | States |
| --- | --- | --- |
| Console and API | `readiness` | Operational, Disrupted, Not known |
| Event ingestion | `ingest` | The same, or Not monitored without canary keys |
| Event search and read | `read` | The same, or Not monitored without canary keys |
| Background processing and retention | `worker` | Operational, Disrupted, Not known |
| Sign-in email | none | Not monitored |

A component is Disrupted while its alert is open, with the time the failures began. It is Operational only after a check
passed. The page shows when it was last checked and says the states are out of date once that is 5 missed runs old, and
never less than 5 minutes. It publishes no uptime percentage and no history.

The page says whether requests succeed. It does not say whether data was affected. Only an operator says that, in a
notice: edit the file given to `--notices` and the next run publishes it.

```json
[
  {
    "title": "Webhooks and alert emails are delayed",
    "updates": [
      { "at": "2027-01-02T09:51:00Z", "state": "investigating", "message": "Background processing has stopped. Events are still accepted." }
    ]
  }
]
```

`state` is `investigating`, `identified`, `monitoring`, `resolved` or `maintenance`. `at` is a UTC time. A file with a
mistake is refused whole: the notices already published stay, `notices.invalid` is printed and the run exits with 3. To
remove the notices, write `[]`.

## Rehearse before relying on it

Against a local or staging deployment, never the hosted one:

1. Start the monitor with a receiver you can read. Stop the worker and leave every store running. After the
   [worker check](worker-progress.md) turns `late` (3 minutes) and 2 more runs, `fired` must arrive.
2. Start the worker. After 2 passing runs, `resolved` must arrive.
3. Stop the receiver and repeat step 1: the run must exit with 4 and the dead man's switch must report the missing
   heartbeat.
4. Stop the monitor: the dead man's switch must report it, and the page must say it is out of date.

Keep the times and the receiver's receipts. Passing tests are not proof that an alert reaches a person.

## What is not done

- No host runs the monitor continuously. No receiver, dead man's switch or status host is configured.
- On 2027-01-01 at 22:13 UTC an external workstation ran the monitor at `86e2cbf9` against the hosted 0.7.0 deployment.
  Readiness and worker checks passed. The dedicated QA project accepted a fictional event and returned it by ID.
  This run generated the status files locally and sent no alerts.
- No alert has been shown to arrive from the hosted deployment. The open items of
  [OPS-01 and OPS-02](cloud-operations-gaps.md#ops-01-telemetry) stay open.
- The monitor cannot tell its own network failure from an outage. Both fail the checks.
- There is no maintenance window: silence the receiver, or stop the monitor and its dead man's switch together.
- Not covered: sign-in email, TLS certificate expiry, request metrics, disk, memory and backups.
