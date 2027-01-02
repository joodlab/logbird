# Scheduled offline backups for Compose and Coolify

[compose_backup.py](../scripts/compose_backup.py) takes an installation **offline** through capture,
upload and recovery-host verification. It leaves live data in place. It never runs Compose up,
migrations, restore, volume removal or retention cleanup. Use it only for a dedicated single-host
installation matching [Compose](../docker-compose.yml) or [Coolify](../docker-compose.coolify.yml).
It requires exactly one healthy app, server, worker, Postgres, ClickHouse and Redis 7 with the stock
multipart AOF layout. External databases, additional writers, scaled replicas, shared queues and
Dragonfly need their own procedures.

This covers the capture portion of [OPS-03](cloud-operations-gaps.md#ops-03-recovery).
Before scheduling, agree on downtime, data region, retention, on-call routing, RPO and RTO.
Rehearse on isolated fictional data first. A verified download does not establish recoverability.
Follow the [fresh-target drill](backup-disaster-recovery.md#isolated-restore-drill), including
deletion reconciliation and the restored-part and retention checks, before serving restored data.

## Prepare the two hosts

Use Linux, Python 3.11+, age and rclone on both hosts. On the source install the release checkout
and its dependencies, a supported Node version, Docker and Compose v2. Use an operator account
with Docker access and a private encrypted staging filesystem. Keep all settings outside Git.
Use mode 0700 for the state directory and hook, 0600 for private files. Set a trusted PATH.
Keep the source release, its environment, Docker context and project fixed throughout the job.
All deploys, including Coolify redeploys, must honor the same exclusive flock on
`<state>/release.lock` and refuse to proceed while `active.json` exists.
Disable independent restarts and redeploys during maintenance.
While the job holds the installation offline, turn off automatic deploys (Coolify auto-deploy, webhooks and
image watchers), start no manual deploy, and run no cleanup that removes stopped containers or unused volumes,
such as `docker system prune`, `docker container prune`, `docker volume prune` or Coolify's automatic cleanup.
The job restarts the stopped containers it recorded, and their volumes hold the live data.

Example source settings at `/etc/logbird/job.json` with placeholders to replace

```json
{
  "project": "logbird",
  "origin": "https://audit.example.org",
  "compose": ["/srv/logbird/docker-compose.yml", "/srv/logbird/docker-compose.backup.yml"],
  "env": "/etc/logbird/installation.env",
  "recovery": "/etc/logbird/site.tar",
  "state": "/var/lib/logbird-backup",
  "remote": "vault:backups/logbird",
  "recipient": "REPLACE_WITH_RECOVERY_HOST_AGE_PUBLIC_RECIPIENT",
  "hook": "/etc/logbird/site-hook",
  "maxAgeHours": 24
}
```

- Use the **running** project name and absolute Compose files in deployment order. For Coolify use
  its deployed Compose file, generated variables and project ID. Supply the native CLI's literal
  `CLICKHOUSE_PASSWORD` as well as Coolify's matching `SERVICE_PASSWORD_64_CLICKHOUSE` in the
  private environment file. Keep the database names and users consistent. The CLI parses this
  file without Compose interpolation. Avoid ambient Compose overrides.
- Prepare a private nonempty `site.tar` for the deployed revision. Include migration image digest,
  source revision, role/grant and ClickHouse access reprovisioning inputs, mount/config files,
  certificate recovery instructions, secret references, QA fixtures and the independently
  protected platform backup reference. Include Coolify recovery references where applicable.
  Keep platform keys separately protected. The site preflight must validate these contents.
  The job adds the environment file, ordered Compose files and exact running image IDs and Docker
  configuration (including secrets) to `recovery.tar`.
- Configure a named S3, SFTP, B2, Azure Blob or GCS rclone remote with separate source and
  recovery credentials. Require immutable storage and independent, protected receipt storage.
  Restrict deletion separately. Validate that the actual endpoint is off-host and in the approved
  region. The script checks the remote type only. Use dedicated prefixes without spaces or dots.
- Configure a fictional canary project's `LOGBIRD_INGEST_KEY` and `LOGBIRD_READ_KEY` in the
  protected job environment. The existing smoke script tests readiness and retains one event
  through the operator-only HTTPS window. It must print its ingest and read PASS.
- Allow staging room for both native archives, the Redis directory and tar, configuration and
  the largest ciphertext, plus engine-side temporary space. Set the recovery host's `TMPDIR`
  to private encrypted storage large enough for the largest artifact and its decrypted copy.

On the independent recovery host install the same script at the same repository-relative path.
Use a separate private `/etc/logbird/verify.json` with a read-only remote pointing to the same prefix

```json
{
  "project": "logbird",
  "remote": "readonly:backups/logbird",
  "identity": "/etc/logbird/recovery.agekey"
}
```

Keep the age identity **only on the recovery host**. Restrict the authenticated connection from
the source to the following fixed command, with pinned host identity and no interactive shell

```sh
python3 /srv/logbird/scripts/compose_backup.py /etc/logbird/verify.json --verify
```

It reads the exact proposed JSON receipt on stdin, downloads each named object separately,
checks ciphertext SHA-256, decrypts, then checks plaintext length and SHA-256. It returns the
SHA-256 of the receipt bytes only after all five pass. This also works for periodic audits
with a trusted, independently retained receipt on stdin. Monitor audit failures independently.

## Connect maintenance and alerts

Supply a site-specific executable. The script calls `site-hook ACTION PROJECT` directly.
Reject unknown projects/actions. Return zero and print **only the action name** after success,
except for `verify`, which must relay the recovery command's digest unchanged. Never just echo
the action. Use short, bounded checks (120 seconds per action, two hours for verification).
Store diagnostics privately. The script suppresses child output from cron.

| Action | Required effect |
| --- | --- |
| `preflight` | Verify the approved maintenance window, service ownership, exact release and site archive, no external writers, free space, remote access, last tested set and pager availability. Abort on uncertainty. |
| `fence` | Idempotently close all public and direct write paths, allowing only operator probes. Drain in-flight requests. Keep the fence in place across process or host failure. |
| `fenced` | Prove rejection from outside the allowlist, no direct writers and the operator window. Called before stopping services and again before restart. |
| `verify` | Relay stdin unchanged over the restricted connection, for example `exec ssh -T -o BatchMode=yes logbird-verifier` with the forced command above. Propagate errors. |
| `unfence` | Open public traffic on the unchanged release and confirm it. Failure triggers another fence attempt. |
| `success` | Persist the final JSON receipt from stdin independently and send the success heartbeat. Include the remote prefix and operator identity in the protected record. |
| `alert` | Page primary and backup operators using the JSON phase and unfinished flag on stdin. Escalate unfinished maintenance as a service incident. Otherwise report a missing backup or overdue set. |

## Schedule and respond

Run from the release checkout with private environment settings loaded. The default reads local
configuration, checks the encryption recipient and inspects the running installation. It does
not call hooks, stop services or upload. Test the site hook separately before enabling execution.

```sh
python3 scripts/compose_backup.py /etc/logbird/job.json
```

Example crontab for two approved daily windows, using a protected wrapper that loads the operator
environment and runs `exec python3 /srv/logbird/scripts/compose_backup.py /etc/logbird/job.json "$@"`

```cron
0 1,13 * * * /etc/logbird/run-backup --execute
*/15 * * * * /etc/logbird/run-backup --check
```

Monitor nonzero exits independently, including invalid configuration, missing tools and alert
delivery failure. Use an external missed-heartbeat alarm for host or scheduler loss. Set the
schedule interval below the approved age limit with enough margin for runtime and variation.
The age check requires a positive size and both SHA-256 digests for each of the five files.
It measures age from the captured boundary in UTC Unix seconds. It reads the local receipt only.
Use `--verify` on the recovery host to check that the stored files still match that receipt.
Take another set before schema releases.

1. The job records phases in `active.json`, stops app, server, worker and Redis in order,
   and checks clean exits. The native CLI checks writers, database fingerprints and archives.
   It copies the whole stopped Redis AOF directory and checks manifest references. Under
   `<remote>/<set>/` expect `manifest.json.age`, `postgres.dump.age`, `clickhouse.zip.age`,
   `redis-aof.tar.age` and `recovery.tar.age`. A prefix alone can be partial. Accept only a
   set with an independently retained final receipt.
2. After a clean drain, even a failed capture or upload attempts a checked reopen. The job
   records restart before starting the original Redis container, verifies persistence and
   health, then starts the original server, worker and app and requires the canary. On capture
   failure it still pages and leaves `last-good.json` unchanged. No failed set is promoted.
3. On ambiguous drain, restart, readiness, canary or unfence failure, verify the public fence
   immediately. The job tries to refence, retains the phase and refuses another run. A hard kill
   may leave private staging data and services in any state. The age check also detects abandoned
   maintenance when the lock is free. Under the release lock inspect the recorded container IDs,
   original images, live stores and AOF, restore dependency readiness and repeat the operator
   canary before reopening. Preserve evidence, resolve the incident and archive the marker
   manually only after confirmation. Never blindly retry, restore old data or clear queue state.
4. Use the trusted receipt's `files` entries (`encrypted`, `bytes`, `sha256`) for the drill.
   Decrypt the native manifest alongside both database files. Inspect the recovery and queue
   archives privately before extracting into new isolated targets. Prove the last acknowledged
   fixture, queue and access state, retention behavior and deletions. Record actual downtime,
   achieved RPO and RTO, digests and alert delivery.

Run `python3 -B scripts/test_compose_backup.py -v` on Linux with age, age-keygen and rclone.
The tests use real encryption and local file copies with fictional Docker, CLI and hook responses.
Rehearse actual fencing, interruption, recovery-host access and paging before relying on a schedule.
