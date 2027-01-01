# Worker progress and retention deadlines

The worker can stop doing its job while every database answers. This check looks at what the worker leaves behind, so it
works when no worker is running.

| Checked | Source | Late after |
| --- | --- | --- |
| Heartbeat: the last receipt sweep the worker consumed (it runs every minute) | Postgres `WorkerProgress` | 3 minutes |
| Last success of the job that opens scheduled [evidence requests](export-evidence.md) (it runs every minute) | Postgres `WorkerProgress` | 3 minutes |
| Last success of the webhook and alert jobs | Postgres `WorkerProgress` | 10 minutes |
| Last success of the hourly retention, sign-in record and alert clean-up jobs | Postgres `WorkerProgress` | 2 hours |
| Longest wait of a due job, per queue | Redis | 10 minutes; 2 hours for `retention`, whose jobs wait behind the sweep |
| Projects whose retention has not completed | Postgres `RetentionRun` | 3 hours |

A job is recorded only after a worker consumed it. Each part is `ok`, `late` or `unknown`. A figure that cannot be read, or
a job never seen, is `unknown` and never counts as healthy.

After an upgrade that adds this check or a new job to it, expect `unknown` until the upgraded worker has run each job once:
a minute for most, up to an hour for the hourly ones. During that time `/readyz?require=worker` answers 503. Plain `/readyz`
does not change.

Every hourly sweep records a completed run for every project, even when nothing expired. A project without one for 3 hours
may therefore still store events past its retention. A project with a
[retention pause](export-evidence.md#retention-lock-and-retention-pause) is not overdue while the pause holds. Its 3 hours start
again when the pause is released.

## Watch it

Run one of these from outside the worker, every minute:

- **An uptime monitor:** `GET /readyz?require=worker` answers 503 unless the worker is `ok`. It returns the status only, no
  project ids. Plain `/readyz` ignores the worker: do not use the parameter for routing or container health checks, or a
  stopped worker takes the API down with it.
- **A command,** with the full report as JSON: `pnpm worker:check` in a checkout, or
  `docker compose run --rm --no-deps worker node dist/progress.mjs`. It exits 0 (`ok`), 1 (`late`) or 2 (`unknown`). For
  each overdue project, `expiredEventsStored` says whether expired events really are still stored.

- **The external monitor:** [`packages/monitor`](external-monitoring.md) asks the same URL from another host, alerts after
  two failed runs and again on recovery, and shows the worker on the status page.

Logbird does not send this alert itself: the worker sends its emails, so it cannot report its own absence. Connect one of
the two to your monitoring, and stop the worker once to see the alert arrive.

## When it is late

1. **Read the full report.** If `jobs` and `queues` are `unknown`, fix Postgres or Redis first.
2. **Heartbeat late:** the worker is stopped, stuck or connected to another queue.
   - Not running: read its last log lines, then start it. `worker.ready` must follow.
   - Running: check that `REDIS_URL` and `BULLMQ_PREFIX` match the API server's, and look for `worker.error`.
   - Still late after 3 minutes: restart it. Stopping waits for the job in progress. If it has to be killed, the next
     worker takes over an interrupted retention run once its 10-minute lease expires.
3. **Heartbeat ok, one job late:** `failedSecondsAgo` shows whether it runs and fails. Find its `*_failed` log line.
   `retention.enforce` fails when any project fails: use the overdue list to find which.
4. **A project overdue:** search the log for `retention.run_failed`, `retention.deferred_pending_deletes` or
   `retention.capability_gate` with its id. For deletes that never finish, see
   [stuck retention deletes](self-hosting.md#stuck-retention-deletes).
5. **Do not** delete events, queues or retention runs by hand. The next sweep retries every project.

It is over when the check answers `ok`, which needs a completed run for each overdue project.

Events that were accepted while the worker was down are safe: the API server stores them. Webhooks, alerts and retention
catch up after the restart. Alert rules about missing activity decide nothing until they have watched a full window again.

## Evidence

2026-12-23, the built worker against local Postgres, ClickHouse and Redis. The tests are
`apps/worker/src/progress-check.integration.test.ts`.

| Step | Command | `/readyz?require=worker` | `/readyz` |
| --- | --- | --- | --- |
| No worker running, old jobs waiting | exit 1, naming the waiting queues | 503 `late` | 200 |
| 2 seconds after the worker was ready | exit 0 | 200 `ok` | 200 |
| Worker killed (SIGKILL), every store healthy | exit 1 after 180 seconds: `ingest-receipts.prune` late | 503 `late` | 200 |
| 2 seconds after its restart | exit 0 | 200 `ok` | 200 |

Not done ([OPS-02](cloud-operations-gaps.md#ops-02-worker-progress)): a monitor connected to the hosted deployment with
proof that its alert arrives, a stop during a retention run longer than the 300-second grace period, and the worker's
memory during retention.
