# Capacity and quota acceptance

`pnpm capacity` sends a small, bounded load of fictional events and checks that no event is lost or counted twice and that
[monthly limits](usage-and-limits.md) hold exactly. It reports times and event rates. Those belong to the machine and the
moment they were measured on: they are not a promise, and they are not the capacity of a hosted deployment.

## Run it locally

Set up the local services and the root `.env` as [CONTRIBUTING.md](../CONTRIBUTING.md) describes, and keep at least 5 GiB
of memory free. Then run:

```sh
pnpm capacity                                    # about a minute
pnpm capacity --report .tmp/capacity.json        # also write the report as JSON
```

It refuses services that are not on this machine. It creates a Postgres database, a ClickHouse database and a Redis
prefix, all with one scratch name that it prints first. It starts two API processes, and removes all of it at the end,
also when a check fails. Ctrl+C stops scheduling requests and lets active requests finish before cleanup. If the process is killed, remove what has that name.

| Step | Default load | Fails when |
| --- | --- | --- |
| Bulk write | 20,000 events, 500 per batch, 4 senders | Any event is rejected or missing from the reply |
| Steady | 15 s of 5 batches (100 events) and 10 reads per second | A request fails or cannot be sent |
| Race for a plan | 7,500 events and 80 queries, two projects, for a fictional plan of 5,000 and 50 | Totals differ from the limits, or the 10 excess batches and 30 excess queries do not all receive `429 quota_exceeded` |
| Beside a workspace at its limit | The steady load, while that workspace sends 10 batches of 1,000 per second | A batch is skipped, gets a different response or leaves data behind, or another workspace's request fails |
| Totals | | Acknowledged, stored and metered events differ |

`--events`, `--batch`, `--senders`, `--seconds`, `--writes` and `--reads` change the load, up to fixed caps (200,000 events,
120 seconds, 40 requests per second). A run stops early once more than 5% of its requests fail. No time fails a run unless
you state a gate: `--max-p95-ms 500`.

Paced requests are timed from the moment they were due, so a stalled server shows as longer times. `senderDelayP99Ms` is
how late the sending process itself was. Trust the times only while it is small beside them.

## Run it against a hosted deployment

This sends real load and stores events. Use an installation you operate, in an agreed time window, with a new empty project
of its own workspace, and with someone watching memory, disk and errors:

```sh
LOGBIRD_CAPACITY_INGEST_KEY=… LOGBIRD_CAPACITY_READ_KEY=… \
  pnpm capacity --target https://logbird.example.com --confirm-host logbird.example.com --report .tmp/hosted.json
```

It needs `https`, the host name twice and a project without events. It runs the bulk and steady steps and compares
acknowledged with stored events. It reads no database, so it does not test limits, and it deletes nothing: delete the
project in its settings afterwards, and confirm that it is gone. The [per-minute limits](limits.md#rate-limits) apply
and are reported as `rate_limited`.

## Results

2027-01-02, release 0.7.0 (`35fc550b`) with the change that added this page, two runs one after the other. Windows laptop (Core Ultra 9 285HX, 24 threads, 68 GB) that
other work was using too. Postgres 18.6 (1 GiB), ClickHouse 26.9 (2 GiB) and Dragonfly 2.0 in containers. No worker ran.
Each run acknowledged, stored and metered the same 35,000 events, and a plan of 5,000 events and 50 queries let through
exactly those on two API processes.

| | Run 1 | Run 2 |
| --- | --- | --- |
| Bulk write, events per second | 2,900 | 1,439 |
| Steady writes, p50 / p95 ms | 773 / 1,189 | 782 / 1,227 |
| Steady reads, p95 ms, fastest to slowest kind | 49 to 127 | 59 to 130 |
| The same reads beside a workspace at its limit, p95 ms | 81 to 161 | 536 to 699 |
| Peak memory of one API process | 591 MB | 597 MB |
| ClickHouse disk per event, all tables | 209 bytes | 211 bytes |

- Each kind of read has 30 samples, so its p95 is the second slowest. p99 would be the slowest one and is left out.
- The same figure differs by up to seven times between the two runs. Compare runs only on an idle machine, and repeat them.
- A write waits until ClickHouse has flushed it, up to a second by setting. Its time says little about load.
- A workspace that keeps sending at its limit still slows the others: its requests are read and checked before they are
  refused. Refusing them before they are claimed takes 89 ms instead of 145 ms for 1,000 events (median of 60 each, old and
  new code in turn in one process), and writes nothing to Postgres.

## What only the hosted deployment can show

Nothing above was run on the hosted deployment. Before Cloud limits are turned on, record there:

- [ ] The run above through its real proxy, TLS and network, at the expected rate and at twice that rate, three times each
  with the exact image digests. Agree on the gate for `--max-p95-ms` first.
- [ ] A limited workspace stopping exactly at a limit with the deployment's own number of API containers, set with
  `scripts/workspace-limits.ts` on a fictional workspace, and taken away again.
- [ ] Memory, CPU, disk and Postgres connections of each container during the run, with the worker, retention, webhooks and
  alerts running. Each API process opens up to 26 connections (10 for queries, 16 for project locks).
- [ ] Hours of steady load, not seconds, and reads next to the history you plan to keep. The
  [load protocol](cloud-readiness-checklist.md#load-protocol) asks for 10 million events in one project.
- [ ] Recovery after an API container, the worker or a database restarts under load.
- [ ] The rate at which a workspace at its limit may keep sending (`INGEST_RATE_LIMIT_PER_MINUTE`), since it slows others.
