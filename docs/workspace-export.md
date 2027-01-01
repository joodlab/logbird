# Workspace export

An owner can download everything a workspace recorded as one ZIP. In **Workspace settings**, open **General** and choose
**Export workspace**. The route is `GET /api/workspace/export`, with a console session. API keys and viewer tokens can't use it.

## What is in it

| File | Contents |
| --- | --- |
| `activity.jsonl` | The workspace's own activity |
| `workspace.json` | Name, slug, and each member's name, email, role and join date |
| `projects/<slug>/project.json` | Project settings and saved views |
| `projects/<slug>/events.jsonl` | Every stored event of the project, with its original payload |
| `manifest.json` | Each events file's export id, rows, bytes, SHA-256 and cutoff, and what was left out |

`manifest.json` is written last. **An archive that has none, or that won't open, is incomplete:** delete it and export again.

Events files use the [`jsonl-evidence` format](exports.md#which-format) and cover all stored history, not only the last 24 hours.
Nothing is masked: masks belong to scoped keys, and only an owner can run this export.

## What is left out

- **Events of projects with [export approval](export-evidence.md#export-approval-and-evidence-requests).** An owner can't use this
  export to skip the second person. Their settings are included, and `excludedProjects` in the manifest names them. Export
  them with an approved evidence request.
- **API keys, sessions and sign-in data, invitations, and webhook endpoints with their secrets.**
- **Alert rules, support cases, safeguards, evidence requests and usage.** The manifest lists all of these under `omitted`.
- Projects created after the export started. A project deleted meanwhile is named in `excludedProjects`.

## Who can run it, and for how long

Only an owner of the active workspace. Logbird checks the role and the session again before each project, every few
seconds while events are read, and before each file completes. Someone who loses the owner role, leaves, or signs out gets a broken
download, and the export is recorded as failed with `access_revoked`. Deleting the workspace ends it too. Bytes already
sent can't be taken back.

Nothing is stored on the server: the archive is created while it downloads, so it leaves no copy to expire or delete.
Canceling the download stops it.

## Consistency

Each events file is a separate export with its own cutoff, `receivedBefore` in the manifest: events received later are not
in it. Files are read one after another, so the archive isn't a snapshot of one moment. Activity recorded in the last few
seconds may be missing.

If retention or another deletion changes a project while its events are read, the whole download fails instead of
finishing with a gap. Start it again. [Retention runs](self-hosting.md) are hourly.

## Limits

- Files are exported one at a time and count toward the same [export limits](exports.md#audit-lifecycle-and-failures): one per
  person, two per workspace, and the server's shared capacity. If it is full at the start, the answer is `429 export_busy`. Later
  files wait up to 90 seconds for it.
- Each project has 15 minutes, and the whole archive two hours. A client that reads nothing for 30 seconds is cut off. An
  interrupted download can't be resumed. For a project that is too large, use [project exports](exports.md) over shorter
  time ranges.
- Chrome and Edge ask where to save the archive and write it straight to disk. A canceled or failed download
  discards the draft. If you chose a new file, the browser may leave an empty file at that location.
  Other browsers, and consoles served without HTTPS, keep the download in the browser until it is complete.
- One export counts as one query toward the [monthly limit](usage-and-limits.md).

## Records

Each events file is recorded in workspace activity as `export.requested` and then `export.completed` or `export.failed`. All
of them carry the same `metadata.workspaceExportId`. With a signing key configured, each completed file also has a
[signed manifest](export-evidence.md#get-a-manifest), found by its `exportId`.
