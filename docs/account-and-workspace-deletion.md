# Account and workspace deletion

Both actions are permanent and require a signed-in session. API keys cannot authorize deletion.
Workspace owners can request deletion under **General** in **Workspace settings**.
To delete your own account, open **Account** and choose **Delete account**. If you are the only owner of
a workspace, transfer ownership or delete the workspace first.

## Delete a workspace

`POST /api/workspace/deletion` with `{ "confirm": "<workspace slug>" }` deletes the active workspace: every project and
its events, export manifests, the workspace's own activity history, and then the workspace. Only an owner can ask, and the
slug must match exactly.

It is refused with `409 project_held` while any project has an active [safeguard](export-evidence.md): a retention lock,
a retention pause or export approval. `details.projects` lists them. Nothing has changed at that point. Releasing a safeguard
takes two owners, so a workspace with one owner has to add a second first.

Export approval counts here although it doesn't protect a single project:

| Active safeguard on a project | Delete that project | Delete its workspace |
| --- | --- | --- |
| `retention_lock` | refused | refused |
| `retention_pause` | refused | refused |
| `export_approval` | allowed | refused |

Export approval decides who may take a copy, not whether events may go, so an owner or admin can still delete that one
project, along with its approval rule and requests. Deleting a workspace removes every project at once on one owner's
word, so there every active safeguard has to be released first, by two owners.

Once accepted (`202`), it **can't be canceled**. From that moment:

- API keys are revoked and running exports are invalidated.
- Nobody can add a project, key, safeguard, member or invitation. Postgres triggers enforce this for every writer,
  including servers from before this release.
- Project and workspace routes answer `409 workspace_deleting`, so nobody reads a half-deleted history.
  `GET /api/me` shows `deletionRequestedAt` on the workspace.

### Progress and retries

`GET /api/workspace/deletion` answers for an owner of the active workspace. `?id=<deletion id>` answers for the person who
asked, also after the workspace is gone.

| `status` | Meaning |
| --- | --- |
| `pending` | Waiting to start, or to retry by itself. `error` says why the last attempt stopped |
| `running` | In progress. `projects.deleted` counts up to `projects.total` |
| `failed` | Ten attempts in a row deleted no project, or a safeguard turned up (`project_held`). An owner sends the same `POST` again to retry |
| `completed` | ClickHouse holds no row for any project or for the workspace, and the workspace is gone |

The API servers do the work; any replica can continue it after a restart or a crash. Each project goes through the same
steps as [project deletion](SPEC.md): lock, wait for writes under way, purge ClickHouse, check that nothing is left, then
delete it from Postgres. A project that can't be deleted yet doesn't hold up the others. The workspace is deleted last, in
the same transaction that records `completed`.

better-auth's own `/api/auth/organization/delete` stays disabled: it would remove the Postgres rows and leave the events.

## Delete an account

1. `GET /api/account/deletion` returns the email address, the number of memberships, and `blockers`: the workspaces where
   you are the only owner.
2. `POST /api/account/deletion/code` emails a six-digit code. It is valid for ten minutes and five wrong guesses, and can
   be requested once a minute.
3. `POST /api/account/deletion` with `{ "confirm": "<your email>", "code": "123456" }` deletes the account and sends a
   confirmation email.

A workspace being created at the same moment counts too: it is written together with its owner. Either it exists first
and blocks the deletion, or the account goes first and the workspace is never created.

With a blocker, step 3 answers `409 last_workspace_owner` and changes nothing. Make another member an owner, or delete
the workspace and wait until it is `completed`. Without working [SMTP](self-hosting.md) no code can be sent, so no
account can be deleted.

| Deleted | Kept |
| --- | --- |
| Profile, sign-in records and codes | Events in every project, including ones that name the person |
| Every session, on every device | Workspace activity, with the recorded name and id |
| Memberships in every workspace | Safeguards and evidence decisions, with the recorded name and id |
| Invitations the person sent | API keys, views, webhooks and invite links they created, without a creator |

**Keys the person created keep working.** Revoke them first if they shouldn't. Each workspace they were in records
`member.account_deleted`, and `member.invitation.canceled` for each open invitation that went with the account.

Deleting an account does not erase a person from recorded events. That is a separate request, for the workspace that
holds the events.

## Find orphaned events

Before Logbird 0.3.0, deleting a workspace through better-auth could remove its Postgres rows and leave its events in
ClickHouse, where retention no longer reaches them. To look for such events:

```sh
pnpm orphans
```

This is a dry run and changes nothing. It lists every stored project id, in any ClickHouse table, that no project or
workspace owns, with its row counts and first and last arrival times.

```sh
pnpm orphans --purge ID --confirm ID --events N
```

This removes one of them. It takes the project lock, checks again that Postgres has no such project or workspace, and
refuses if the number of events differs from `N`, the number the dry run listed.

**Removal only works on test databases for now:** both servers must be local and both database names must contain
`scratch`. Use the same [connection restrictions as deletion replay](#rehearse-reconciliation-on-an-isolated-restore).
Nothing removes orphaned events by itself, at startup or on upgrade.

## Backups

A restored backup can bring back accounts and workspaces deleted after it was taken. Keep an independently protected
inventory through the latest accepted deletion. Include unfinished workspace requests, which cannot be canceled.
If you cannot establish its origin, completeness or cutoff, keep traffic fenced. An older backup's own receipts
cannot tell you what happened later. Older backups retain deleted data until they expire.

### Rehearse reconciliation on an isolated restore

Run from a matching source checkout with dependencies installed and the Prisma client generated. Stop writes and
deletion runners first. With `DATABASE_URL` pointing at the source, capture the two receipt tables in one consistent
read. Use a new path in a protected directory outside the checkout. Keep the inventory and its provenance separate
from the backup. The command prints counts and refuses to overwrite the file.

```sh
node --import tsx apps/server/reconcile-deletions.ts --capture "$inventory"
```

Switch to the **isolated restore**. The rehearsal requires local Postgres and ClickHouse databases with `scratch` in
both names. Verify the restored pair, migrations, project ownership and raw and derived counts against the
[backup checkpoints](backup-disaster-recovery.md). Use the maintenance identity with full table visibility.
Set `DATABASE_URL`, `CLICKHOUSE_URL`, `CLICKHOUSE_DATABASE`, `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD` for this pair.
Use plain database names containing only letters, digits, underscores and hyphens. Set the Postgres host and port
in the URL authority and the database in its path. The only accepted query options are `connection_limit`,
`sslmode` and `application_name`. Unset `PGOPTIONS` and avoid relying on `PGPORT`. Use a ClickHouse HTTP(S)
origin without a database path or query options. These restrictions also apply to orphan removal.
Keep the API, workers and other writers stopped. Use a single operator.

```sh
node --import tsx apps/server/reconcile-deletions.ts --inventory "$inventory"
node --import tsx apps/server/reconcile-deletions.ts --inventory "$inventory" --confirm "$digest"
```

The first command is read-only. Review the endpoints, database names and matching workspace and user IDs in private.
For the second command use the digest from that reviewed plan. It binds those targets and the inventory bytes.
It cannot authenticate the source or detect every missing receipt. The tool refuses conflicting receipts, missing
event tables and [orphaned streams](#find-orphaned-events). Never infer ownership of an orphan from a name or slug.

Creating a deletion requires the original requester's restored owner role. An already accepted, unfinished deletion
can resume after that person leaves or deletes their account. The request ID, workspace, requester, request time
and workspace closing time must match. Every purge still checks safeguards. Live requests still require an owner.
Replay preserves the request ID and time, recomputes progress from restored projects and checks the stored rows.
Accounts follow only after all workspaces finish. The last-owner rule still applies. Replay keeps the original
account receipt time and sends no email or synthetic member activity. IDs already absent are skipped. Retain the
external inventory for older restores even when the restored database has no row for an ID.

Each deletion commits separately. If interrupted, keep the restore fenced, investigate the reported failure,
wait for any live lease to expire and repeat the dry run before retrying. Resolve ownership or safeguard discrepancies
from verified records. Never bypass a hold. After success, repeat the dry run and require empty ID lists, verify
removed keys and sessions fail, and read known events with a neighboring workspace's key. Record the exact revisions,
time and results. This rehearsal covers workspace and account receipts only. Standalone project removals, retention,
production recovery and the other disaster recovery checks still require separate verification.

To exercise the fictional restore test, use freshly migrated local scratch databases with empty deletion tables,
an isolated Redis namespace and a local Mailpit sink. Run only the drill against that pair.

```sh
LOGBIRD_DELETION_DRILL=1 pnpm --filter @logbird/server test src/account-deletion.integration.test.ts -t 'replays verified'
```

## Upgrade

Apply the additive Postgres migration `20261223180000_account_and_workspace_deletion` before starting the API. Update every
API replica before anyone deletes a workspace: an older replica still answers reads of a workspace that is being deleted.
Update every API replica before anyone deletes an account, too. Up to 0.6, a server writes a new workspace and then its
owner, in two steps. If the account is deleted in between, the workspace stays without an owner. Nothing in Postgres can
tell that apart from a workspace whose owner is about to be written, so no migration can prevent it.

After a rollback the triggers stay in place and an unfinished deletion waits until a newer server runs.

## Limits

- As with project deletion, ClickHouse must be a single node.
