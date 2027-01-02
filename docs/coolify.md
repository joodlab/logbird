# Logbird on Coolify

The hosted instance is planned on Coolify behind Cloudflare at `logbird.joodlab.com` after the repository is open-sourced. Provisioning and deployment remain separate steps. See the [architecture decision](decisions.md).

Use the Git repository Docker Compose build pack. The default file pulls published GHCR images; no application compilation runs on the destination. Confirm the selected version exists on the [release page](https://github.com/joodlab/logbird/releases) first. Pull/start time depends on the host and network. The committed file publishes no host ports. Only app:4600 should receive a public domain.

1. Open Projects, choose the project/environment, then New Resource (some versions show + New).
2. Choose Public Repository and enter `https://github.com/joodlab/logbird.git`. Select a pinned branch/revision and destination server. For a private fork instead, use your authorized private GitHub App installation or a deploy key.
3. Select Docker Compose build pack / Compose build strategy. Set Base Directory `/` and Docker Compose Location `/docker-compose.coolify.yml`. Save, load and review Compose content.
4. Under Domains, assign app `https://audit.example.com:4600`. The suffix selects the internal listener; visitors use ordinary HTTPS. Do not assign domains to data services, server, migrate or worker.
5. In Environment Variables, confirm SERVICE_URL_APP_4600 represents the public console URL with scheme. Set APP_URL explicitly to `https://audit.example.com` if necessary; the definition defaults it to SERVICE_URL_APP_4600. SERVICE_FQDN_APP_4600 contains a hostname without scheme and cannot be APP_URL.
6. Confirm generated SERVICE_PASSWORD_64_POSTGRES, SERVICE_PASSWORD_64_CLICKHOUSE, SERVICE_HEX_64_QUERY and SERVICE_PASSWORD_64_AUTH. Reuse identical names across services; never regenerate on redeploy. Query password must be exactly 64 lowercase hex characters. Configure SMTP_* and MAIL_FROM (for Postmark on 587 set SMTP_REQUIRE_TLS=true; see [SMTP](self-hosting.md#smtp-and-first-login)), or explicitly enable AUTH_LOG_SIGN_IN_CODES=true temporarily. On a public instance set AUTH_SIGNUP=restricted and AUTH_SIGNUP_DOMAINS to your company domain before configuring SMTP, so strangers cannot create accounts. Keep the default TRUST_PROXY=2 (Coolify's proxy plus the console) while the API stays private; when the domain is proxied through Cloudflare, also follow [Behind Cloudflare](#behind-cloudflare-client-addresses). Leave database URL overrides empty for bundled services.
7. Set LOGBIRD_VERSION to `0.7.1` (or another tested release, without `v`), then deploy and inspect Deployment Logs: data services become healthy, migrate exits successfully, API becomes healthy, then worker/app start. Correct migration failures before continuing. Check Runtime Logs for unhealthy services.
8. Open the console, request the code, sign in, create workspace/project, and send the [quickstart curl](self-hosting.md). Check /readyz publicly. Disable code logging and redeploy once SMTP works.
9. Upgrades: block ingress and stop writers, take matched backups, pin the matching tested Git revision and LOGBIRD_VERSION, redeploy, then verify login, event readback, readiness and worker receipts before reopening ingress. Preserve volumes and generated credentials; do not delete storage to fix an upgrade. Coolify does not run `selfhost-init.sh`: if Environment Variables contains `LOGBIRD_IMAGE_REGISTRY=logbird` (the pre-2026-11-08 default), delete it so the default `ghcr.io/joodlab` names apply. Preserve LOGBIRD_VERSION and all generated secrets across redeploys.

The dependency images are pinned by multi-platform digest, matching the ordinary
Compose stack. Keep both files aligned when updating those pins. Use the native
[backup/restore procedure](self-hosting.md#native-backup-and-fresh-storage-restore)
with the same stopped-writer boundary. This file mounts `config/clickhouse-backups.xml`
into ClickHouse, enabling the named `backups` disk without a second Compose file.

On the destination host, find the resource's generated project with
`docker compose ls`, then translate native commands to
`docker compose -p <uuid> -f <generated-compose-file>` with its actual environment,
or use `docker exec` / `docker cp` on the recorded container names. Skip the native
`-f docker-compose.backup.yml up -d clickhouse` step: this file already mounts the
backup disk. Command translation and recovery remain unverified in #77.

All four application roles use `pull_policy: always` and contain no build section.
The migration dependency still gates the API and worker. Live Coolify upgrade
acceptance remains tracked in #77.

When upgrading from a release older than 0.5.0, verify every old API replica has stopped before
redeploying the worker. This includes replicas outside the Coolify resource. See
[Background retention on upgrade and rollback](self-hosting.md#background-retention-on-upgrade-and-rollback).

For the 0.7.0 upgrade, follow [Upgrade to 0.7.0](self-hosting.md#upgrade-to-070); from 0.7.0, see [Upgrade to 0.7.1](self-hosting.md#upgrade-to-071). From 0.4.1, stop `app`, `server` and
`worker` on the destination host as in the [next section](#first-webhook-delivery-upgrade) before you redeploy, so no
0.4.1 API server runs next to the new worker.

[`logbird restore --migrate` and `preflight`](operator-commands.md#before-an-upgrade-preflight) on Coolify:

- This file publishes no database ports. Restore the backup on separate Postgres and ClickHouse servers of the same
  versions that the checkout can reach.
- If you name the databases with `--postgres-container` and `--clickhouse-container`, preflight cannot see the writers.
  Block ingress at the proxy or in front of it, and check with `docker ps` that `app`, `server` and `worker` are stopped.
- Rehearse on an earlier backup and time it. The restore and check of the final backup run inside the outage.
- Keep `AUTH_SIGNUP`, `AUTH_SIGNUP_DOMAINS` and the other settings as they are during the upgrade.

This procedure has not been run on Coolify ([#77](https://github.com/joodlab/logbird/issues/77)).

When upgrading from a release older than 0.6.0, check Webhook Settings for filters held for review and
verify affected saved views open with explicit attribute references before
reopening ingress. See [Client and location fields on upgrade](self-hosting.md#client-and-location-fields-on-upgrade).

### First webhook delivery upgrade

After blocking ingress and draining in-flight requests, run `docker compose stop app server worker`
on the destination host with the resource's generated project, Compose file and environment described above.
Check `docker compose ps --all app server worker` with the same invocation and verify every old `server`
container has stopped before pressing **Redeploy**. Stop any previous-version servers outside that resource
that can still ingest. An event accepted during overlap with the new worker can remain searchable while
its webhook delivery is missed. See [Webhook delivery on upgrade](self-hosting.md#webhook-delivery-on-upgrade)
for the search and cursor reconciliation procedure.

## Build from source

For unreleased/custom code, configure the Compose Location to load
`docker-compose.coolify.yml,docker-compose.build.yml` in that order if your Coolify
version supports multiple Compose paths. Select the exact source revision. The
override supplies builds and separate local image names. If your Coolify version
accepts only one file, merge the four service entries from the build override into
the loaded Compose content, retaining the original environment/dependencies and
magic variables. Review the resolved content before deploying. Returning to
published images means removing that override and selecting LOGBIRD_VERSION.

This guide does **not support a data-only restore through the Coolify UI**. A normal
deployment includes migrate; do not deploy an empty recovery target and then copy
database archives into it. Use the standalone, empty Compose recovery project in
the linked procedure, normalize and pass its recovery/cutover gates first. Handing
that restored installation back to Coolify, a data-only UI workflow and provider
backup/restore behavior remain unverified in [#77](https://github.com/joodlab/logbird/issues/77).
An experienced destination-host operator may manage data-only containers outside
the UI, but this guide does not establish that workflow or authorize changing a
running resource's generated project/volume identities.

A local Compose simulation cannot validate Coolify's secret generator or reverse
proxy. The [release guide](releases.md) describes tag-driven publication and the
separate architecture/runtime acceptance gates.

The file uses documented Compose interpolation, nested `${APP_URL:-${SERVICE_URL_APP_4600:?}}`, and required-value operators. Magic credential identifiers are single tokens: POSTGRES, CLICKHOUSE, QUERY, AUTH. Extra underscores can change generator parsing; avoid names such as SERVICE_PASSWORD_DB_PASSWORD.

## Sources and validation limits

Checked official documentation on 2026-11-05 for magic names, URL/FQDN semantics, port suffixes, nested defaults, persistent generated secrets and Git build-pack setup:

- [Compose knowledge base](https://coolify.io/docs/knowledge-base/docker/compose).
- [Compose build pack](https://coolify.io/docs/applications/build-packs/docker-compose), now redirecting to [the current reference](https://coolify.io/docs/applications/builds/docker-compose).

Static validation uses `docker compose --env-file .env.coolify-test -f docker-compose.coolify.yml config -q` with simulated magic values. A disposable runtime simulation is pending in #77; its local-only override will publish a loopback app port, since this file has none. Coolify itself, GitHub App access, dashboard secrets, domain routing, public ACME, hosted upgrades and recovery remain unverified. No Coolify screenshots are claimed.

## Behind Cloudflare: client addresses

Coolify's proxy (Traefik) doesn't trust forwarded headers by default. When the domain is proxied through
Cloudflare, it writes the Cloudflare edge address into X-Forwarded-For, and that address changes between
requests. With only `TRUST_PROXY=2`, one visitor is counted as several clients, so per-client rate limits,
audit context and the sign-in email's "requested from" line all show Cloudflare addresses.

Set `LOGBIRD_CLOUDFLARE_RANGES` on the resource to fix this for Logbird alone. Traefik's settings and other
resources on the server stay as they are.

1. Check the conditions. The `app` service publishes no host port, so every request reaches the console through
   Traefik. Traefik has no `forwardedHeaders.trustedIPs` and no `forwardedHeaders.insecure` on its entrypoints
   (Coolify's default). The DNS record is proxied.
2. Copy the current ranges from <https://www.cloudflare.com/ips-v4/> and <https://www.cloudflare.com/ips-v6/>
   into `LOGBIRD_CLOUDFLARE_RANGES`, separated by commas or spaces. List Cloudflare's ranges only. Never add a
   private, Docker gateway or server address: any request from a listed address can name its own client address.
3. Keep `TRUST_PROXY=2` and redeploy. The setting needs a console image that contains it:
   0.7.1 or later; older images ignore the variable.

The console then checks the address Traefik wrote. When it is inside the ranges, the console forwards the
`CF-Connecting-IP` value as the client address in place of the edge address. Cloudflare sets that header itself
on every request it forwards, so a visitor can't choose it. In every other case nothing changes:

- A request from any other address (for example one sent straight to the server) is counted under the address
  Traefik saw, and its `CF-Connecting-IP` is ignored.
- A request from Cloudflare without exactly one valid address in `CF-Connecting-IP` is counted under the edge
  address, as before.
- A malformed list turns the check off and the console logs `LOGBIRD_CLOUDFLARE_RANGES has an invalid range`.
  Each range needs a prefix length, and `/0` is refused.
- An empty list is the default behavior, for installs that don't use Cloudflare.

Limits:

- The check shows that a request came through Cloudflare's network, not that it came through your zone.
  Binding the origin to one zone needs Cloudflare Authenticated Origin Pulls on the Traefik router, which is
  a separate infrastructure step that Logbird doesn't configure.
- Traefik has to see Cloudflare's address as the connection's source. If it sees a Docker gateway address
  instead (this can happen for IPv6 without `ip6tables`), those requests stay grouped under that address. Fix
  the source address on the host; don't add the gateway to the list.
- When Cloudflare changes its ranges, requests from a range that isn't listed fall back to the edge address
  until you update the list. Nothing becomes less strict.

Check it after the deploy, from one operator host:

1. Within one minute, send three `POST /api/session/sign-out` requests to the public origin with no cookie and
   with `Origin` set to the public origin. Each answers 401 and counts against the auth limit without sending
   mail or touching a session. (`POST /api/auth/sign-out` answers 409 and is counted the same way.)
2. On the server, list the limiter keys of that minute:
   `docker exec <redis container> redis-cli --scan --pattern '{logbird}:rate:auth:POST:*'`. The keys hold a
   SHA-256 of the address, never the address. Your three requests must share one key with the value 3
   (`redis-cli get '<key>'`). Several keys with the value 1 mean the edge address is still in use: check the
   ranges, the image version and the console's log.
3. Repeat from a second, independently routed host. It must get its own key.
4. Send one more request from the first host straight to the server's address (`curl --resolve`), with a
   documentation address such as `203.0.113.9` in `CF-Connecting-IP`. It must be counted under the host's own
   address: no key may end in the SHA-256 of the address you made up (`printf '%s' 203.0.113.9 | sha256sum`)
   followed by the window number.

Don't lower the limits or delete limiter keys for the check. This procedure has not been run on the hosted
instance yet.

## Hosted marketing site (logbird.joodlab.com only)

The console remains the public front door. Set `LOGBIRD_SITE_URL=http://logbird-site:4620`
to forward marketing pages, `/site-assets/`, `/site-api/`, media and discovery files
to a private site server. Anonymous `/` visits see the site; a non-empty Logbird
session cookie keeps `/` on the console. API, sign-in and invitation routes stay on
the console. Self-hosters leave `LOGBIRD_SITE_URL` empty for the existing behavior.

Create a separate Docker Compose resource using `/docker-compose.site.yml`, with
no public domain or host ports. Set its `WEB_*` build variables (the site URL is
`https://logbird.joodlab.com`, and so is `WEB_APP_URL`: the console origin, the site
links `/login` itself), SMTP settings and
`WEB_TRUST_PROXY` for the actual proxy chain (the console applies
[`LOGBIRD_CLOUDFLARE_RANGES`](#behind-cloudflare-client-addresses) to the site's requests too, so the
count stays the same behind Cloudflare). The named `/data` volume holds waitlist
submissions; preserve it across redeploys. The privacy policy and terms name the
operator from `WEB_ORG_NAME`, `WEB_PRIVACY_EMAIL`, `WEB_LEGAL_ADDRESS`,
`WEB_GOVERNING_LAW`, `WEB_HOSTING_PROVIDER`, `WEB_EMAIL_PROVIDER` and
`WEB_MAILBOX_PROVIDER`. The site stays noindex while any release blocker in
`apps/www/src/lib/release.ts` is open: among them `WEB_SITE_URL`,
`WEB_SECURITY_EMAIL`, `WEB_CONTACT_EMAIL`, the publisher name (`WEB_ORG_NAME`)
and the privacy mailbox (`WEB_PRIVACY_EMAIL`); see also
`marketing/copy/legal-privacy.md`. `WEB_GOVERNING_LAW` and `WEB_LEGAL_ADDRESS`
are not blockers. Setting one of them (a legal address that names the country
will do) is recommended before indexing: until then the terms' governing-law
clause isn't pinned to a country. Add them whenever they're known. The privacy policy says each form submission is
emailed to the team, and until `WEB_PRIVACY_EMAIL` exists the form is the channel
for privacy requests, so on the hosted site `SMTP_*`, `MAIL_FROM` and
`WAITLIST_NOTIFY_TO` are required, not optional: test them with one submission
after each deploy. Empty `SMTP_PORT`, `SMTP_SECURE` and `SMTP_REQUIRE_TLS` default
to `587`, `false` and `false`, as in the console's Compose files (Postmark on 587
also needs `SMTP_REQUIRE_TLS=true`); the site's own `1025` default is only for
local development with Mailpit.

Set `LOGBIRD_STACK_NETWORK` to the existing Logbird Compose resource's network name,
usually its Coolify resource UUID. On the destination host, use `docker network ls`
and match the Logbird resource UUID shown in Coolify; confirm with
`docker network inspect <uuid>`. The site joins that external network as
`logbird-site`, so the console can reach it privately. Deploy the site before
setting the console's `LOGBIRD_SITE_URL` and redeploying the console.

The forwarding ships in the console image, so `LOGBIRD_SITE_URL` takes effect only
from the first release that contains it; older console images ignore the variable.
The site is not a release image: Coolify builds it from the selected revision, so
copy changes deploy without a release. Point the site resource at `master` once the
release that introduces the forwarding is live: redeploying it then picks up merged
copy changes and the latest CHANGELOG.md. The site reads the published release
list when it builds, so after each release redeploy it **without cache** (an
unchanged source would otherwise reuse the cached build and keep the old list), then
confirm `/changelog` lists the new version. A new top-level site path needs a console
release first (`apps/app/server/site-paths.ts`); until then it is a console 404.
Same origin also means shared trust: site scripts run on the console's origin, so
keep the site's strict per-page CSP.
The site joins the stack's network, so recreating the `logbird` resource (new UUID)
means updating `LOGBIRD_STACK_NETWORK` and redeploying the site. Rolling back means clearing
`LOGBIRD_SITE_URL` and redeploying the console; `/` then signs visitors in again.

After a deploy, check the shared origin with
`SHARED_ORIGIN=1 BASE_URL=https://<console origin> pnpm --filter @logbird/www check:live`:
the forwarded paths must carry the site's own security headers, and console paths
(sign-in, unknown pages) must never answer with a site page.

### Form submissions

The site stores each contact and early-access submission in one JSONL file per
day of receipt (UTC) under `/data/waitlist.jsonl.d/` (`2026-11-11.jsonl`, mode
600). Submissions stored before that layout stay in `/data/waitlist.jsonl`, which
nothing appends to any more. It keeps them for `WEB_FORM_RETENTION_MONTHS` calendar
months (a build variable, default 24, 1–120): a submission sent on 31 March with
one month expires on 30 April. The privacy policy states the same period.

The site deletes expired submissions itself, ten minutes after it starts and then
every six hours, logging `waitlist.retention` with counts only.

- A day's file is deleted whole once even its last moment is past the period, so a
  submission is never deleted early. Counting the six-hourly runs, it goes at most about
  30 hours after it expires; the privacy policy says "within two days".
- The older single file is trimmed record by record. Lines in it that can't be
  dated (not valid JSON, say from a crash mid-write, or without a `receivedAt`) are
  older than the moment day files began. The first cleanup records that moment in
  `/data/waitlist.jsonl.legacy-until`, and such lines go once the period has passed
  for it. Until then the log line is `warn` with an `unreadable` count. When the
  older file is empty, it and the marker are removed. In day files, unreadable lines
  go with their day.
- Backups of the `/data` volume hold copies of submissions until they rotate out.
  The privacy policy says deleted data can remain in a backup until that backup
  expires on its regular rotation, so keep that rotation short.
- The cleanup never touches today's file, the only one new submissions go into, so
  it can't lose one, even if two site containers ever shared the volume.
- It runs only in the production server with `WAITLIST_FILE` set, which the site
  image does: never in `vite dev`, while a build prerenders pages, or for the source
  default file.

A crash or a full disk mid-write can leave a torn line; the next submission then
starts on a new line, so it stays readable. A failed write answers 503 and logs
`waitlist.store_failed` with the error code only. Writes aren't flushed to disk one
by one, so a power cut right after a submission can lose it. The notification
email to the team is its second copy.

To change the period, set the variable and redeploy the site; the policy text and
the cleanup change together. Run one site container per `site-data` volume, and
don't scale the site service beyond one replica.

Redeploys don't overlap containers. The site is a Docker Compose resource, and
[Coolify doesn't do rolling updates for Compose](https://coolify.io/docs/applications/deployments/rolling-updates):
it runs `docker compose up`, and Compose recreates the service, stopping the old
container before it starts the new one. So the old and new sites never write to the
volume at the same time, and the site is briefly unavailable during a deploy. On the
first deploy of day files, the old version's last submissions are in
`/data/waitlist.jsonl`, which the cleanup trims record by record. After a rollback to
an image from before retention, delete `/data/waitlist.jsonl.legacy-until`: that
older image appends to `/data/waitlist.jsonl` again, so the marker's date no longer
bounds every line in it.

To delete one person's submissions on request, run this in the container that
serves the site:

```sh
docker exec <site container> node waitlist/admin.mjs forget someone@example.com
```

It removes that address from every day's file and the older file, and prints how
many submissions it removed, never their contents. If there's no store at
`WAITLIST_FILE` (the wrong path, or run outside the site's container), it says so
and deletes nothing. Lines that aren't valid JSON
are removed too when they contain the address; any others are counted, so check
them by hand. It rewrites files new submissions may still go into. It shares a lock
with the site's writers in that container, so it never loses a submission. Don't
run it from another container. On failure it prints one of three messages:

- "Nothing was deleted: …" when nothing changed.
- "Some submissions for that address were removed, but not all: …" when some files
  were rewritten and another failed. Fix the cause and run it again.
- "The submissions were removed, but the result may not be on disk yet: …" when
  every file was rewritten but flushing the last change to disk failed. Check the
  disk and run it again, which is safe.

Also delete the notification emails for that address from the team mailbox. Run it
as the image's default `node` user, as above. If you do run it as root, the rewritten
files keep their original owner, so the site can still write to them. From a source
checkout, `pnpm --filter @logbird/www waitlist:forget someone@example.com` does the
same for the `WAITLIST_FILE` in the root `.env` (default
`apps/www/.data/waitlist.jsonl`).

The Cloudflare build (not used by the hosted site) stores submissions in the
`WAITLIST_KV` namespace with the same lifetime as a KV expiry. Keys written before
that expiry existed have none. From `apps/www` (its `wrangler.jsonc` names the
binding), list them with
`wrangler kv key list --binding WAITLIST_KV --remote --prefix waitlist:`, read one
with `wrangler kv key get --binding WAITLIST_KV --remote <key>` and delete the
expired ones with `wrangler kv key delete --binding WAITLIST_KV --remote <key>`.
Without `--remote`, Wrangler 4 acts on local development storage only. On request,
delete the keys whose value has that email address the same way.

A KV record keeps the expiry it was written with. If you **lower**
`WEB_FORM_RETENTION_MONTHS` on the Cloudflare build, every existing record still has
the old, later expiry, so after redeploying, go through **all** of them. Each key
starts with the time it was received (`waitlist:<ISO time>:<id>`); its new deadline
is that time plus the new number of calendar months (on a shorter month's last day
when the day doesn't exist).

- If the deadline has passed, delete the key (`wrangler kv key delete … --remote`).
- Otherwise, write the record again with the new deadline:
  `wrangler kv key get --binding WAITLIST_KV --remote <key>`, then
  `wrangler kv key put --binding WAITLIST_KV --remote <key> '<value>' --expiration <deadline in Unix seconds>`.

Raising the period needs the same pass if existing records should be kept longer.
The Node server needs neither: its cleanup checks every record against the current
period.
