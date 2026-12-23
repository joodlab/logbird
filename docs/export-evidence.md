# Export evidence and project safeguards

Four opt-in parts, all off until you turn them on:

- [Signed manifests](#signed-manifests): a signed statement of what an export contains, checked offline.
- [Export approval](#export-approval-and-evidence-requests): exports of a project need a second person.
- [Scheduled evidence requests](#scheduled-evidence-requests): a request is opened for each day, week or month.
- [Retention lock and legal hold](#retention-lock-and-legal-hold): events can't be deleted early, or at all.

They are API-only for now; the console has no screens for them yet.

## Signed manifests

Every completed export then has a manifest: the file's SHA-256, byte and row counts, the range, filter, scope and masks
applied, who asked for it and who approved it, and [what it does not show](#what-a-manifest-does-not-show).

### Turn it on

Make an Ed25519 key once and keep it in your secret store:

```sh
openssl genpkey -algorithm ed25519 -outform DER | base64 | tr -d '\n'
```

Set the result as `LOGBIRD_INTEGRITY_SIGNING_KEY` on the API server only. Use the same key on every API replica. An
invalid value stops the server at startup. Without the key, exports work as before and have no manifest.

Logbird publishes the current public key at `GET /v1/integrity/keys` as a JWK Set. Save a copy and give it to whoever
checks your exports. If you change the key, keep the old public key: Logbird serves only the current one, and older
manifests verify only with the key that signed them.

### Get a manifest

Download the export, then ask for its manifest with the id from the `X-Logbird-Export-Id` header:

| Caller | Route |
| --- | --- |
| Console session, any member of the workspace | `GET /api/workspace/exports/:exportId/manifest` |
| Read key or viewer token, only for an export it ran itself | `GET /v1/exports/:exportId/manifest` |

| Answer | Meaning |
| --- | --- |
| `200 { exportId, kid, manifest }` | `manifest` is a compact JWS. Save the answer next to the export. |
| `409 export_pending` | The export has not finished being recorded. Retry after a second. |
| `409 export_not_completed` | The export failed or its outcome is unknown. Discard the file. |
| `404 manifest_unavailable` | No signing key was set when the export completed. |

The manifest is stored in the transaction that records `export.completed`, so an interrupted or failed export never has
one. Manifests are kept after the project's events expire and after the project is deleted.

### Check a file offline

`packages/evidence/verify-export.mjs` is one file with no dependencies. It needs Node 22 or later and makes no network
requests:

```sh
node verify-export.mjs events.jsonl --manifest manifest.json --key logbird-keys.json
```

`--key` takes a JWK Set, one JWK or a PEM public key. `--json` prints the result as JSON. Exit code 0 means every check
passed, 1 that a check failed, and 2 that an input could not be read.

It checks:

- the signature, against the key you supplied. If this fails, nothing else in the manifest is reported;
- the file's SHA-256, size and row count;
- for both JSONL formats, that every row belongs to the project, time range, receive time and scope in the manifest.

It prints masks and the filter as the manifest states them and does not check either against the rows. CSV rows are
counted, not compared.

The format is standard, so other tools can check the signature: a JWS (RFC 7515) with `alg` `EdDSA`, `typ`
`logbird-export-manifest+jws` and `kid` the key's RFC 7638 thumbprint.

### What a manifest does not show

Each manifest carries the limits that apply to it in `coverage.limits`, and the verifier prints them:

| Limit | Applies | Meaning |
| --- | --- | --- |
| `not_client_receipt` | always | It covers the bytes the server sent, not who saved them or when. |
| `stored_events_only` | always | Events never received, or deleted before the export, are not in it and not listed. |
| `event_truth_unverified` | always | Events are what senders reported. |
| `filtered` | with a filter | Events that don't match are left out. |
| `scoped` | with a scoped key or viewer token | Events outside the scope are left out. |
| `masked` | with field masks | The original values of those fields are not in the file. |
| `normalized_only` | CSV and `jsonl` | The original payloads are not in the file. |
| `starts_before_retention` | when it does | Older events in the range may already have expired. |
| `range_not_ended` | when it hasn't | Events received after the export started are left out. |

The signature shows that the holder of the private key signed the manifest. It says nothing about changes made to stored
events before the export, and whoever holds the private key can sign anything. A manifest is therefore worth as much as
the way you got the public key: take it from a channel you trust, not from the same place as the file. The `issuer`
field is a label, not proof of who signed.

`requestedBy.impersonator` is always null: Logbird has no way to act as another console user. Impersonation recorded in
the events themselves is in the rows, and the verifier counts it for JSONL files.

## Export approval and evidence requests

An owner or admin turns approval on for a project:

```http
POST /api/projects/:projectId/safeguards
{ "kind": "export_approval", "reason": "Two people for every export" }
```

From then on every export of the project, from the console, a read key or a viewer token, in every format, answers
`403 export_approval_required`. The way to export is an evidence request:

1. Any member opens one: `POST /api/projects/:projectId/evidence-requests` with `format`, `from`, `to`, `q` (optional)
   and `reason`.
2. A **different** owner or admin decides: `POST …/evidence-requests/:requestId/approve` or `/reject`, with an optional
   `note`.
3. The requester downloads it: `GET …/evidence-requests/:requestId/export`. The range, filter and format are the ones
   approved; the route takes no parameters.

An approval lasts 7 days, and the requester can download again until then. The requester or an admin can cancel a
request, which also withdraws an approval. The manifest names both people. Evidence requests also work in a project
without the approval rule.

Approval covers exports only. Members can still search and open events, and read keys can still page through
`GET /v1/events`: revoke or scope the keys if that matters. An owner who controls two accounts can approve their own
request.

## Scheduled evidence requests

An owner or admin can have a request opened for every period:

```http
POST /api/projects/:projectId/evidence-schedules
{ "cadence": "weekly", "format": "jsonl-evidence", "q": "action:billing.*", "reason": "Weekly billing evidence" }
```

`cadence` is `daily`, `weekly` (from Monday) or `monthly`, in UTC. Within a minute or so of the end of a period, the
worker opens one pending request for it, in the name of whoever created the schedule. Someone else must still approve
it, and the creator downloads it. A schedule never approves, exports or sends anything, and Logbird sends no
notification: list the project's requests to see what is waiting.

If the creator leaves the workspace, the schedule stops with `disabledReason: "owner_left"`.
`DELETE …/evidence-schedules/:scheduleId` removes a schedule and keeps the requests it opened.

## Retention lock and legal hold

An owner or admin places either one with `POST /api/projects/:projectId/safeguards` and a `reason`:

| | `retention_lock` | `legal_hold` |
| --- | --- | --- |
| Lowering `retentionDays` | refused | refused |
| Deleting the project or its sample data | refused | refused |
| Events expiring under the current policy | continues | **paused** |
| Raising `retentionDays`, ingest, reads, exports | allowed | allowed |

Refusals are `409 project_held`. A database trigger refuses the same changes for scripts and for servers from before
this release. While a hold is active, `GET …/retention` answers `purgePaused: true`.

Releasing any safeguard takes two owners:

1. One owner asks: `POST …/safeguards/:safeguardId/release-request`. `DELETE` on the same path withdraws it.
2. A different owner confirms: `POST …/safeguards/:safeguardId/release`. The first must still be an owner.

A workspace with a single owner has to add a second one first. Once a hold is released, the next hourly retention run
deletes everything that expired meanwhile.

What a hold does not cover:

- **Ten years.** ClickHouse removes events 3,650 days after they were received, hold or not.
- **Deletion already started.** `deletionPendingAtStart: true` on the safeguard means a deletion was under way when it
  was placed, so some events may be gone.
- **Direct database access.** Someone with write access to ClickHouse or Postgres can still delete events or remove the
  safeguard.
- **Workspace activity and other projects.** A safeguard covers one project.
- **A retention lock during an upgrade.** A server from before this release can delete a locked project's events before
  the trigger refuses to delete the project itself. A legal hold stops it before any event is deleted.

## Workspace activity

Placing, asking to release, withdrawing and releasing a safeguard, every step of an evidence request, and creating,
deleting or disabling a schedule are recorded; see the [action catalogue](workspace-audit.md#activity-action-catalogue).

## Upgrade

Apply the additive Postgres migration `20261223120000_export_evidence` before starting the API and worker. Rolling back
the code leaves the tables and the trigger in place, so locks and holds still apply; older servers answer a refused
deletion with a generic error, ignore `export_approval` and sign no manifests.
