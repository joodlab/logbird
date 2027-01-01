# Operator commands

`logbird` can check, back up and test the upgrade of a self-hosted installation, and run Logbird from source with
fictional data. The commands use the scripts, migrations and Compose files of a checkout of this repository, so run them
there after `pnpm install`:

```sh
pnpm logbird doctor
```

They support the procedures in [Self-hosting](self-hosting.md) and [Backup and disaster recovery](backup-disaster-recovery.md)
and do not replace them.

- Without `--execute` a command reads, checks and prints its plan. It writes nothing.
- No command stops a service, changes a key, resets a database, starts an upgrade or writes to the installation it backs up.
- The exit code is 0 when no check failed, 1 when one did and 2 when the command could not run.
- A `SKIPPED` line was not checked, so it proves nothing. `--json` prints the same report for other tools.

## Name the installation

Give `doctor`, `backup`, `restore` and `preflight` what you give to `docker compose`:

```sh
pnpm logbird preflight --env-file .env --project logbird --compose-file docker-compose.yml
```

The default is `.env` in the checkout and the project that Compose finds there. If Compose does not run your databases,
name their containers with `--postgres-container` and `--clickhouse-container`. The user and database names then come from
`DATABASE_URL`, `CLICKHOUSE_USER` and `CLICKHOUSE_DATABASE`. A database outside Docker needs its provider's backup
procedure.

## Check an installation: `doctor`

```sh
pnpm logbird doctor
pnpm logbird doctor --url https://audit.example.com
```

It checks the settings without printing a secret, the state of the services, and `/livez` and `/readyz`. Set
`LOGBIRD_INGEST_KEY` and `LOGBIRD_READ_KEY` of a **test project** in your shell and add `--execute` to send one fictional
event and read it back by its id. The event stays in that project.

It does not send a test email or check TLS certificates, retention or webhooks.

## Back up and prove it: `backup`, `restore`

Block ingress and stop the writers first. The command refuses to start while `app`, `server` or `worker` runs.

```sh
docker compose stop app server worker
pnpm logbird backup --out /srv/backups             # the plan
pnpm logbird backup --out /srv/backups --execute
```

It reads row counts and checksums of both databases, captures both, and reads them again. If anything changed, a writer was
active and no set is kept. A set holds `postgres.dump`, `clickhouse.zip` and `manifest.json`. **It contains customer data and is
not encrypted.** It leaves out the Redis queue, ClickHouse users and policies, the environment file and certificates.

A finished backup is not yet a proven one. Restore it:

```sh
pnpm logbird restore /srv/backups/logbird-20261223T100000Z-1a2b --normalize --migrate --execute
```

| Step | What must be true |
| --- | --- |
| Files | Sizes and SHA-256 values match the manifest |
| Destination | The copy is named `logbird_verify_…` and exists in neither store. Other names are refused |
| Compatibility | The servers are not older than the ones the set came from, and have the space |
| Isolation | No view in the copy names another database |
| Content | Every Postgres table and the ClickHouse events and derived tables have the captured counts and checksums |
| Definitions | Columns, indexes, constraints, triggers, functions and enums are the same |
| Totals | The minute, entity and attribute tables agree with the raw events |
| `--normalize` | The same holds after `scripts/clickhouse-restore-normalize.sql` |
| `--migrate` | The migrations of this checkout run on the copy, and no row is lost |

The result is written to `verification.json` in the set, with the SHA-256 of the manifest it belongs to, of the normalization
script, and of every open migration and the code that ran it. The copy is dropped unless you add
`--keep`. If the command is killed, it can leave a `logbird_verify_…` database, a file in `/tmp` of the Postgres container or one
in the ClickHouse backup folder. Look at them before you remove them.

The copy is made on the same servers as the installation and uses their disk, memory and CPU. For the
[fresh-storage drill](self-hosting.md#native-backup-and-fresh-storage-restore), name a separate Compose project instead.

- You can restore a set on other servers, by naming them instead of the installation. The result still belongs to the
  installation the set was taken from.
- `--migrate` needs `DATABASE_URL` and `CLICKHOUSE_URL` to reach the copy from this machine. The bundled Compose databases are
  not published, so the command fails the check `reachable copy` there. Restore the set on separate servers whose ports are
  published on this machine, with the same versions.
- `events_lateness_by_hour` is not compared, because its rows expire.
- Sign-in, stored keys, retention and the queue are not covered. Use the
  [recovery gate](self-hosting.md#recovery-gate-with-ingress-blocked).
- Restore never writes to an installation's own database. Follow [Cut over](self-hosting.md#cut-over) for that.

## Before an upgrade: `preflight`

Check out the version you want to run and install its dependencies. Then, in this order:

1. Block ingress and stop `app`, `server` and `worker`. Keep them stopped until the upgrade is done.
2. Take the final backup.
3. Restore it with `--normalize --migrate`.
4. Run preflight:

```sh
pnpm logbird preflight --set /srv/backups/logbird-20261223T100000Z-1a2b
```

It reads the installation and fails when:

- `app`, `server` or `worker` runs, or a server is too old
- a migration failed, was changed after it ran, or is not in this checkout
- a ClickHouse mutation is still running, or a table of an interrupted migration or restore is left
- the derived tables disagree with the raw events, or a migration that copies the event index lacks space
- the set is from other databases, or either database changed since the capture
- the set was not restored, compared and normalized, or the recorded result does not show all of it
- the open migrations, or the code that runs them, are not exactly what ran on the copy

A set taken earlier fails as soon as the installation has one more event. That is intended: returning to it would lose that event.

The restore may run on other servers than the installation's. If their Postgres major or ClickHouse minor version differs,
preflight warns that the restore and the migrations are not proven for your versions.

Preflight does not start the upgrade. Follow [Upgrades and backups](self-hosting.md#upgrades-and-backups), and read the sections
there for the releases you pass.

### What a passing preflight proves

At the moment it ran, both databases were the ones the set was taken from and held the content the set holds. That set was restored
and compared, and the open migrations of this checkout ran on the copy without losing a row.

It does not prove:

- **That nothing is written afterwards.** One write makes the result stale. With `--postgres-container` and
  `--clickhouse-container`, preflight cannot see which writers run, and reports that as skipped.
- **The images you start.** It checks the files of this checkout. Use the images of the same version.
- **That the tools are the same.** The Prisma version is compared. Node.js, the ClickHouse client library and other
  dependencies are not.
- **What the set leaves out:** the Redis queue, ClickHouse users and policies, the environment file, and the content of
  `events_lateness_by_hour`.
- **That nobody edited the set.** The checksums find damage and mix-ups. They are not a signature.

The set is tied to the identifiers of the two databases. A restored copy, a cut over or a major Postgres upgrade makes new
databases, so take a new backup after it. ClickHouse can merge two events with the same id at any time, which also counts
as a change. If the Postgres user may not read the cluster's identifier, the database's own number and the content are compared.

### When a check fails

| Failed check | What to do |
| --- | --- |
| `writers`, `unchanged source` in `backup` | Stop every server and worker that uses the databases, and capture again. No set was kept |
| `interrupted work` | Finish the migration or restore first. The table it names can hold the only complete copy |
| `file …` | Copy the set again from its off-host location |
| `postgres rows`, `clickhouse rows`, `restored totals` | The set is not proven. Keep it and the source, find the reason, and take a new one |
| `backup source` | Use a set of this installation. Check `--env-file`, `--project` and the container names |
| `current data`, `writers` in `preflight` | Stop the writers, take a new backup, restore it, and run preflight again |
| `restore proof`, `normalization`, `rehearsal` in `preflight` | Restore the set again from this checkout with `--normalize --migrate` |
| `normalization`, `migrations` in `restore` | Do not upgrade. The installation is unchanged, because only the copy was used |

## Run from source: `dev`

```sh
pnpm logbird dev --env-file .env               # the checks and the plan
pnpm logbird dev --env-file .env --execute     # serve until Ctrl+C
pnpm logbird dev --env-file .env --check --execute   # one round trip, then stop
```

It uses the Postgres, ClickHouse and Redis servers that `DATABASE_URL`, `CLICKHOUSE_URL` and `REDIS_URL` name, and starts none.
They must be on this machine. It creates the databases `logbird_dev_<name>` and marks them as its own. A database with that
name and without the mark is refused. Choose `--name` and `--port` to run more than one.

With a mail catcher on this machine in `SMTP_HOST`, it signs in a fictional person, creates a project, sends an event and reads
it back with `scripts/selfhost-smoke.mjs`. SQL mode is off, because its ClickHouse user belongs to the whole server. Logs are in
`.tmp/logbird-dev/<name>`. The databases stay when it stops.

## Benchmarks: `benchmark`

```sh
pnpm logbird benchmark                               # the profiles, nothing is measured
pnpm logbird benchmark --run reads --execute         # a small one, after logbird dev
```

| Profile | Measures | Run by this command |
| --- | --- | --- |
| `reads` | Five timings of each read on 2,000 events, one request at a time | Yes |
| `ingest-sdk` | One SDK process until its events are stored | No, a load run |
| `capacity` | Concurrent writes and reads, and whether monthly limits hold exactly. See [capacity acceptance](capacity-acceptance.md) | No, a load run |
| `scoped-reads` | p50 and p95 with and without a tenant scope | No, a load run |
| `late-arrivals` | Insert throughput with and without the lateness rollup | No, a load run |
| `webhook-discovery` | Finding events for 1, 10 and 100 endpoints | No, a load run |
| `event-identity` | Inserts and reads next to 10 million events | No, a load run |

The list prints the existing script and the requirements of each profile. Run load profiles yourself, on a machine and in
databases you may load. To compare two runs, use the same commit, versions, event count and idle machine, and keep the JSON
report: it records them.

`reads` shows that the reads work and gives a baseline for the same machine. It is not a capacity figure. **No profile measures**
sustained ingest with retention, history of the size you plan to keep, backup and upgrade times at that size, or servers on
more than one machine. See [Sizing](self-hosting.md#sizing).

## Test these commands

The unit tests need no service. The integration test backs up, damages and restores a small fictional installation, runs preflight
against another one and with a changed migration, and drops only the databases it created:

```sh
cd packages/cli
LOGBIRD_CLI_TEST_ENV=/path/to/.env LOGBIRD_CLI_TEST_POSTGRES=postgres LOGBIRD_CLI_TEST_CLICKHOUSE=clickhouse \
  pnpm exec vitest run test/ops.integration.test.ts
```
