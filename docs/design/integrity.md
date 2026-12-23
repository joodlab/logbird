# Record integrity: options and a recommendation

Status: proposal for the owner's decision, 2026-11-29. Of phase 1, signed manifests and an offline verifier are built
(2026-12-23, [export evidence](../export-evidence.md)). They cover the exported file only: `eventsRoot`, comparing two
exports event by event, publishing retired keys and an npm package are not built, and neither is any later phase. Logbird
claims no tamper evidence, and the marketing guards that enforce that (`apps/www/src/content/comparisons.ts` lists
"Tamper evidence: None"; the content tests reject "tamper", "immutable", "integrity" and "proof" near the export
digest) stay as they are.

The owner asked for record integrity similar to evlog's `signed(..., { strategy: 'hash-chain' | 'hmac' })`. This
document maps both strategies onto Logbird's ingest, retention and read paths ("hash-chain" is option (a), "hmac" is
option (c)), compares them with two alternatives, and recommends a phased plan.

## Summary

- **Recommended:** sealed, signed **Merkle checkpoints** per project per hour of arrival, each checkpoint committing to
  the previous one (a hash chain of checkpoints, not of events). Leaves are salted hashes of the existing `v1:`
  identity fingerprint, so exact retries map to the same leaf by construction, and deleting an event's content (and its
  salt) leaves only an anonymous leaf hash behind. Verification still works after retention.
- **First step (about 1–1.5 engineer-weeks):** signed export manifests. Cheap, no ClickHouse migration, useful on its
  own, and it builds the key management and the verifier the later phases need.
- **Not recommended:** a per-event hash chain at ingest (it needs a per-project sequencer in the ingest path and breaks
  on ambiguous async inserts), per-event signatures (cost without benefit over checkpoints), HMAC for anything a third
  party verifies, and client-side signing in the SDKs.
- **The honest limit:** a checkpoint signed with the instance's own key only shows a change against a checkpoint someone
  else kept. Against a dishonest operator, integrity comes from **anchoring** (customer-held copies, a public log), not
  from the signature.

## 1. What exists today

| Mechanism | What it gives | Why it is not tamper evidence |
| --- | --- | --- |
| `v1:` identity fingerprint (`packages/clickhouse/src/identity.ts`) | SHA-256 over key-sorted parsed input plus resolved timestamp; decides exact retry vs `duplicate_id_conflict` | Computed on demand from the stored row; anyone who edits the row also changes what it hashes to |
| Export record `sha256`, `bytes`, `rows` (`docs/exports.md`) | Matches a file to the producer's output | Stored in Logbird's own workspace activity, which the same operator can edit; unsigned |
| Immutable ids, receipts, maintenance fences | No silent replacement of an event through the API | Database administrators and direct ClickHouse writers bypass the API |
| Webhook signatures (Standard Webhooks `v1`, HMAC-SHA256) | The receiver knows a delivery came from the endpoint's secret holder | Symmetric; says nothing about what is stored later |

## 2. Threat model

"Detect" below means a verifier holding the right artefacts can show that a sealed record changed, disappeared or
appeared after sealing. No option prevents a change; all of them make it visible to someone who checks.

| Adversary | Capabilities | What we want | Out of reach for every option |
| --- | --- | --- | --- |
| **Database admin** (ClickHouse or Postgres access, no signing key) | Edit, delete or insert rows; edit checkpoint rows | Any change to a sealed event, leaf or checkpoint is detected | Changes before sealing; dropping an event before it is stored |
| **Compromised Logbird operator** (cloud staff or self-host operator; holds the signing key) | Everything above plus re-signing, rewriting checkpoints, changing code | Detect rewrites of history that someone outside the operator already saw | Anything the operator does before a checkpoint leaves its control; refusing to record new events |
| **Customer disputing a record** ("we never sent that", "you changed it") | Holds their own copies, if they kept any | Logbird can show the content it held at sealing time, and when | Proving the customer's system really sent it: ingest authenticates by API key, and events don't record which key sent them |
| **Attacker with ClickHouse write access only** | Same as a database admin, through a leaked writer credential | Same as the database admin | Rows injected before the sealer runs are sealed as if genuine (narrowed by the receipt cross-check, section 3b) |

Logbird never proves that an event's content is true: it seals what it received. `occurredAt` is the sender's claim;
only arrival time is Logbird's.

## 3. Options

### The shared building block: a leaf per event

Options (a) to (c) need one salted hash per event that a third party can recompute; (d) uses the fingerprint alone.
Proposed:

```text
fingerprint = the existing v1 identity digest (hex SHA-256 of the key-sorted {input, timestamp})
inner       = SHA-256("logbird-leaf-v1\0" || salt[16] || len(project_id) || project_id
                       || len(event_id) || event_id || received_at_ms (int64 BE) || fingerprint)
leaf        = SHA-256(0x00 || timestamp_ms (int64 BE) || inner)          -- RFC 9162 leaf prefix
node        = SHA-256(0x01 || left || right)                              -- RFC 9162 node prefix
```

- **Canonical, not raw JSON.** The fingerprint already ignores whitespace, key order and number spelling, and exact
  retries compare it, so a retry that Logbird accepts as identical is identical for integrity too. Raw request bytes
  differ per retry and the stored `payload` text may be re-encoded by a future migration. The canonical form must be
  specified for outside verifiers: keys sorted by UTF-16 code unit (`StringComparer.Ordinal` in .NET), JSON numbers
  as their canonical exact decimal, then `JSON.stringify`. Reference vectors already exist in the identity tests.
- **Salt.** 16 random bytes per event, generated at ingest and stored in the event row. Without it, a kept leaf of a
  deleted event lets anyone who guesses its content ("user X signed in at T") confirm the guess; audit events are low
  entropy. The salt is deleted with the row by the existing verified DELETE, so no new deletion step can fail on its
  own.
- **Occurrence time in the clear** so a verifier can check that a deleted leaf was older than the retention cutoff
  (section 4) without the content.

### (a) Per-project hash chain at ingest

Mechanics: each event's link is `H(previous link || leaf)`, assigned when ingest accepts it; the head is stored and
periodically signed.

| Aspect | Assessment |
| --- | --- |
| Ordering | A chain needs one total order per project. Ingest runs on several API processes under a *shared* project lock; the order would need a per-project sequencer (a Postgres head row updated under a row lock per batch, or a single writer), serialising every batch of a project and adding a round trip to every 202 |
| Async inserts | The link must be assigned before ClickHouse confirms the write. An ambiguous async insert (`ingest_pending`) leaves a link whose row may land 70 seconds later, or never. Recovery then needs signed "void" links, and a recovered write with its original receipt clock lands after links that follow it |
| Exact retries | Fine: they don't reinsert, so they don't append |
| Verification | Linear: proving one event needs the whole segment from the last trusted head. No compact inclusion proof, so a tenant cannot verify its slice without receiving every other tenant's leaves |
| Deletes | Deleting a prefix keeps the boundary link. Deleting in the middle (late events, sample removal) needs a kept link per deleted event |
| Cost | Write-path latency and contention on every batch; about 32–40 bytes per event |

Verdict: reject per event. Keep the chain one level up: each checkpoint in (b) commits to the previous checkpoint, which
gives the same "nothing was removed from the sequence" property without touching ingest.

### (b) Periodic Merkle checkpoints with signed roots (recommended)

Mechanics:

1. **Sealer (worker, every minute).** Reads newly settled events per project in `(received_at, event_id)` order up to
   the same bound webhook discovery uses: database time minus the async-flush bound and margin (15 seconds), and never
   past the millisecond before the project's oldest unconfirmed ingest receipt. Recovered writes keep their original
   receipt clock, and the fence already holds the sealer behind them. It computes leaves and writes them to a new
   ClickHouse table `integrity_leaves (project_id, arrival_hour, timestamp, leaf)` with no ids and no content.
2. **Checkpoint (hourly per project, once the fence passes the hour).** Leaves of the arrival range are ordered by
   `(timestamp, leaf)` and hashed into an RFC 9162 tree. The header
   `{ v, projectId, seq, receivedFrom, receivedTo, leafCount, root, prev, sealedAt, kid }` is signed with Ed25519
   (`lbc1.<base64url(header)>.<base64url(signature)>`, the same shape as viewer tokens) and stored in Postgres
   (`IntegrityCheckpoint`). `prev` is the hash of the previous header, and ranges are contiguous
   (`receivedFrom = prev.receivedTo`); a quiet hour extends the next range instead of producing an empty header.
3. **Receipt cross-check (hardening).** Because leaves are computed within a minute or two of arrival, the sealer can
   check that each row has an ingest receipt (receipts live ten minutes). A row in ClickHouse without one (a direct
   writer, an injected row) is sealed but flagged in the checkpoint's `unreceipted` count, which the verifier reports.
   Operator tools that write ClickHouse directly (`--sink direct`, benchmarks) show up there, which is correct. When
   the sealer falls behind by more than the receipt window, the check is skipped for that range and the checkpoint
   says so, rather than flagging every row.
4. **Anchoring (optional, phase 3).** A customer pulls (or receives) each signed header and keeps it; a daily cloud-wide
   root over all projects' latest headers is published to a public git repository and timestamped with an RFC 3161
   authority. A public transparency log (for example Sigstore Rekor) is possible but adds a third-party dependency and
   makes the daily root world-readable; it only ever carries hashes.

Why leaves are ordered by occurrence time inside a checkpoint: retention deletes `timestamp < cutoff`, so in every
checkpoint the deleted leaves form a prefix. A later compaction can replace a fully expired prefix by O(log n) subtree
hashes.

| Aspect | Assessment |
| --- | --- |
| Ingest cost | One salt column; nothing else on the request path |
| Worker cost | One extra read of each new event's payload plus a SHA-256 per event (about a microsecond). At 10M events/day per project, about 116 events/s |
| Proof cost | An inclusion proof reads one checkpoint's leaves (about 17 MB for an hour at 10M events/day), cacheable per level |
| Storage | 16-byte salt per stored event (incompressible, deleted with it); about 40 bytes per leaf (timestamp plus hash) for as long as the leaf is kept; one header per project per hour. Must be measured against representative fictional traffic: hashes don't compress, so expect a noticeable share of the compressed event size |
| Window of exposure | Unsealed events (normally under an hour, longer while a receipt is stuck) can be changed undetectably |
| Failure modes | Sealer down: the backlog grows and the console shows "Sealed through <time>"; sealing resumes and is never skipped. Stuck receipt: sealing waits like webhook discovery does. Restore from backup: ClickHouse and Postgres are not transactionally aligned, so leaves or events may be missing; the verifier reports them and the operator records a signed restore statement |

### (c) HMAC or Ed25519 signatures per event or per batch

| Variant | Cost | What it proves | Verdict |
| --- | --- | --- | --- |
| HMAC per event | Cheap; 32 bytes per event | Only to someone holding the key, who can also forge. Useful for the operator's self-check, never for a customer or auditor | Reject for verification; checkpoints already give the self-check |
| Ed25519 per event | Tens of microseconds per signature, so tens of milliseconds of CPU per 1000-event batch; 64 bytes per event | "The key holder signed this", which against the key holder proves nothing more than a checkpoint does | Reject |
| Ed25519 per batch, returned in the 202 (a signed acknowledgement over the batch's leaves) | One signature per batch | If the **client keeps** the acknowledgement, it later proves Logbird accepted exactly these fingerprints at that time, even against a dishonest operator who drops or rewrites them. The only option that covers omission after acknowledgement | Optional phase 4, only if customers ask: it needs SDK storage of acknowledgements, and most clients won't keep them |

Key management, which (b) and (d) need as well:

- **Algorithm.** Ed25519 (RFC 8032). Every signature carries a `kid`.
- **Self-host.** A dedicated `LOGBIRD_INTEGRITY_SIGNING_KEY`, generated by a setup command. It is not derived from
  `BETTER_AUTH_SECRET`: rotating that secret is routine (it signs everyone out, see `docs/security.md`), while a signing
  key must outlive it and be rotatable on its own. On a single VM the key sits next to the database, so it adds little
  against that host's administrator; say so in the self-hosting docs and point to anchoring.
- **Cloud.** A KMS-held asymmetric key (Ed25519 where the KMS supports it, otherwise ECDSA P-256 with a second `alg`).
  Hourly headers are a low KMS call volume; per-batch acknowledgements (phase 4) would need a local key certified by
  the KMS key.
- **Rotation.** New `kid`; old public keys stay published forever with `notBefore`/`notAfter`; nothing is re-signed.
- **Compromise.** Publish the revocation time. Headers signed by that key after it are untrusted unless anchored
  before it.
- **Publication.** `GET /v1/integrity/keys` and, for the cloud, the same key set in the public repository, so a verifier
  never trusts a key only because the server that signed with it served it.

### (d) Signed export manifests only

Mechanics: a completed export already records `sha256`, `bytes` and `rows`. Add a manifest, signed like a checkpoint
header: `{ exportId, projectId, format, range, receiveFence, query, rows, bytes, sha256, eventsRoot, producedAt, kid }`.
`eventsRoot` is a Merkle root over `(id, received_at, fingerprint)` in file order, computed while streaming. A complete
JSONL evidence file carries each event's payload and timestamp, so a verifier recomputes every entry from the file
itself, and the manifest stays a few hundred bytes however large the export. CSV and normalized JSONL can't
reproduce the fingerprint, so their manifests sign the file digest only. The stream has no envelope, so the manifest
is returned by the existing export lookup after completion. The customer keeps it with the file.

| Aspect | Assessment |
| --- | --- |
| Proves | The file is what this Logbird instance produced at that time; a later export of the same events can be compared event by event (same id and receive time, different fingerprint = changed; missing id = removed or expired) |
| Doesn't prove | Anything about the period before the export, or events never exported. Against the operator it holds only for manifests the customer kept |
| Cost | A few hundred bytes per export in the existing record; one SHA-256 per event while streaming (the identity code already computes the fingerprint); no ClickHouse migration |
| Failure modes | The manifest is written after the last page; an interrupted export has no manifest, matching today's "no digest without completion" rule |

## 4. Deletion: retention, sample data, project and workspace deletion, GDPR

Deleting content must never make the remaining record unverifiable, and what is kept must not itself be personal
data.

What survives a deletion in (b): the leaf row `(timestamp, leaf)` and the header. No event id, no content, and the salt
is gone with the row. Without the salt and content, nobody, including the operator, can link the leaf hash to a person
by guessing. Whether that is anonymous in the GDPR sense needs the owner's legal review; the design keeps the
retained data to an occurrence time and a hash so that review can conclude it.

How the verifier tells deletion from tampering: for a checkpoint it fetches the surviving events of the arrival range,
recomputes their leaves and matches them against the leaf rows. A leaf with no event is then:

| Cause | How it is explained | What the verifier can still prove |
| --- | --- | --- |
| Retention | By rule: the leaf's clear occurrence time is before the retention cutoff in force. Retention changes are themselves workspace activity events, which are sealed | Everything else in the checkpoint is unchanged; N events expired. It cannot prove *which* events expired |
| Sample removal | A signed deletion record listing the leaf positions and the reason | Same |
| Erasure of one person's events (not built; see `docs/cloud-accounts-design.md`) | Signed deletion record, one position per event | Same; the record never names the person |
| Anything else | Unexplained: reported as **missing** | Something removed a sealed event outside Logbird's deletion paths |

An attacker who deletes events already older than the cutoff, before retention runs, is indistinguishable from
retention. That is acceptable: retention would have deleted them within the hour.

| Option | Retention | Project or workspace deletion | Kept after deletion |
| --- | --- | --- | --- |
| (a) chain | Prefix: keep the boundary link. Late or out-of-order events: a link per deleted event | Delete the chain | 32–40 bytes per deleted event in the middle |
| (b) checkpoints | Leaf rows stay; later compaction replaces a fully expired checkpoint by its header and an expired prefix by O(log n) subtree hashes | Delete leaves, headers and deletion records with the project. Copies already anchored or held by the customer contain only hashes and counts. A signed "project deleted at T, last checkpoint N" statement goes to workspace activity, which workspace deletion removes in turn | About 40 bytes per expired event until compaction; one header per checkpoint |
| (c) signatures | A deleted event takes its signature with it; nothing to verify | Nothing to keep | None, but nothing is provable either |
| (d) manifests | The customer's kept file and manifest still hold the fingerprint; a later export shows the id missing and the customer can see it was older than retention | Logbird keeps nothing | None in Logbird |

Account deletion keeps workspace events (cloud accounts design), so it does not touch integrity data.

## 5. Interactions with the rest of Logbird

- **Exact-retry idempotent ingest.** An exact retry does not insert a physical row, so it creates no leaf. A
  `duplicate_id_conflict` stores nothing. When `ReplacingMergeTree` holds several physical versions of a legacy event,
  the sealer reads the same selected physical row exports read.
- **Ingest recovery.** A write recovered with its original receipt clock is behind the sealer's fence until it settles,
  so it is sealed in its arrival checkpoint. A row that appears in an already sealed range anyway (a direct
  administrative write, a restore) is reported as **unsealed in a sealed range**, never silently sealed later.
- **Imports, backfill and late events.** Logbird doesn't backfill, but clients import history through ordinary ingest
  with old `occurredAt` values. They are sealed by arrival, so a checkpoint proves when Logbird received an event, never
  when it happened. Completeness can be checked per **arrival** range. For an occurrence range it would mean checking
  every later checkpoint, because an event can arrive up to 3650 days after it occurred. An imported event already older than
  the project's retention is deleted within the hour; if it was sealed first, its leaf is explained by rule. The
  webhook delivery window only filters deliveries; it does not change sealing.
- **.NET and TypeScript SDKs: no client-side signing.** The signing key would live on the same servers as the
  application whose actions are being audited, so a compromised application signs whatever it wants. A browser can't
  hold a key secret from the person running the browser. Both SDKs would need byte-identical canonicalization and a key
  distribution story. The threat it addresses, Logbird changing records, is covered by
  checkpoints plus anchoring. A customer who wants their own signature can put it in `metadata`: the fingerprint covers
  the full payload, so Logbird's seal commits to it. The only SDK work worth doing later is keeping signed
  acknowledgements (option c, phase 4).
- **Scoped read keys and viewer tokens.** A tenant verifies its own slice with Merkle inclusion proofs: for each event,
  the salt, the leaf position, the sibling hashes and the signed header. Sibling hashes are hashes of other tenants'
  salted leaves and reveal no content. They do reveal the tree size, the project's event count for that arrival hour.
  Accept and disclose that, or later build per-tenant subtrees (which then reveal the number of active tenants). Masked
  scopes (`ip`, `user_agent`, `actor_email`) cannot recompute the fingerprint, so their proof reports "included,
  content not checkable under this mask". The proof endpoint applies the scope exactly like search and export.
- **Workspace activity.** The `ws:<organization>` stream has its own project id and receipts, and is sealed like any
  project, so retention changes, key changes and exports are themselves on the record.
- **Exports.** Complete JSONL evidence exports gain an additive `integrity` member per line (`salt` and the checkpoint) so a
  customer can verify from a file without calling the API. CSV and normalized JSONL can't carry enough to recompute
  the fingerprint.
- **Multi-node ClickHouse.** Unsupported today for the same reasons as the maintenance fences; the sealer inherits that
  limit.

## 6. Verification UX

A new package `@logbird/verify`, with a `logbird verify` command, works offline from artefacts and online against an
instance. It pins public keys from the customer's own copy, never only the ones the instance serves.

| Command | Input | Checks |
| --- | --- | --- |
| `logbird verify export <file> --manifest <m>` | Export file and its signed manifest | Signature and key validity; file SHA-256 and byte count; per-line fingerprints recomputed into `eventsRoot` |
| `logbird verify export <new> --against <old file>` | A later export and an earlier verified one | Per event: unchanged, changed, missing (expired or not) |
| `logbird verify checkpoints --store <dir>` | Headers fetched from the instance, plus the ones the customer kept | Signatures, contiguous ranges, `prev` chain, kept headers identical to served ones (detects rewritten history) |
| `logbird verify range --from --to` | Evidence export, leaves and headers for an arrival range | Recomputes every root; matches leaves to events; classifies every unmatched leaf |
| `logbird verify event <id>` | Inclusion proof (read key or viewer token) | Leaf recomputation, path to the root, header signature |

Each run prints a report like this and exits non-zero on any finding other than explained deletions:

```text
Project prj_… arrival 2026-11-01T00:00Z – 2026-11-29T00:00Z, 672 checkpoints (#1 – #672), keys k1
Signatures valid; ranges contiguous; chain intact; 672 of 672 headers match your stored copies
Events checked 1,204,331 · leaves 1,310,002 · expired by retention 105,671 · deleted by record 0
Unexplained missing 0 · changed 0 · unsealed in a sealed range 0 · sealed without receipt 0
Not covered: events received before sealing started on <date>; events received after 2026-11-29T00:00Z;
whether event contents are true; which client sent them.
```

API: `GET /v1/integrity/keys`, `GET /v1/integrity/checkpoints?from&to` and `GET /v1/integrity/proof?eventId=`, with
read key or viewer token, scope applied, contracts first in `packages/contracts`.

Console: project Settings gains an Integrity section ("Sealed through 14:00 UTC", lag, last checkpoint, counts of
unreceipted rows). Event detail shows "Sealed in checkpoint #1234 (14:00–15:00 UTC)" and "Download proof". The console
never shows a green "Verified" badge: a page served by the same instance that signs cannot independently verify that
instance. "Sealed" is the server's statement; "verified" is what the CLI says with the customer's own keys and headers.

## 7. Options against threats

| | Database admin | Compromised operator | Customer dispute | ClickHouse-write attacker | Survives deletes | Ingest cost |
| --- | --- | --- | --- | --- | --- | --- |
| (a) chain at ingest | Detects after signing | Only with anchoring | Weak (linear proofs) | Detects after signing | Needs stubs in the middle | High |
| (b) checkpoints | Detects after sealing | Only with anchoring | Strong (inclusion proof, sealing time) | Detects after sealing; unreceipted rows flagged | Yes, by rule or record | None |
| (c) HMAC per event | Detects (key holder only) | No | No | Detects if the key is elsewhere | Nothing left to verify | Low |
| (c) signed acknowledgements | Yes, where the client kept them | **Yes**, where the client kept them | Strongest | Yes | Yes | One signature per batch |
| (d) signed manifests | Detects between two exports | Only for manifests the customer kept | Good for exported data | Detects between two exports | Yes, on the customer's side | None |

## 8. Recommendation and phased plan

| Phase | Scope | Effort (one engineer who knows the code) | Migrations |
| --- | --- | --- | --- |
| 1. Signed export manifests | Signing key config and `kid`; `GET /v1/integrity/keys`; signed manifest for completed exports; `@logbird/verify` with `verify export`; docs | 1–1.5 weeks | Additive Postgres column for the signed manifest; no ClickHouse |
| 2. Sealed checkpoints | Salt column; `integrity_leaves`; `IntegrityCheckpoint` and deletion records; sealer with the webhook fence and receipt cross-check; retention, sample and project-deletion integration; proof endpoints; console status; `verify checkpoints/range/event`; real-service proofs including retention, recovery and restore | 4–6 weeks | ClickHouse (needs the owner's approval) and additive Postgres |
| 3. Anchoring and tenant proofs | Customer pull or push of headers; daily cloud-wide root to a public repository plus RFC 3161 timestamp; viewer-token proofs; leaf compaction if storage measurements call for it | 2–3 weeks | Additive Postgres |
| 4. Signed acknowledgements (only on demand) | Per-batch signature in the 202; TypeScript and .NET SDK options to persist acknowledgements | 2–3 weeks | None |

Existing data, stated honestly: events stored before phase 2 have no salt and no seal, and they remain unverifiable.
A retroactive "baseline seal" would prove only that nothing changed after the day it ran, and next to real seals it
reads as more than that, so the recommendation is not to offer it. Exports made before phase 1 have no manifest. The
console says "Not sealed (received before sealing started)" for such events, never a blank.

Public wording, per phase. Update the marketing guards deliberately with each phase, one claim at a time:

- **After phase 1:** "A completed export comes with a manifest signed by your Logbird instance that covers the file
  and, for complete JSONL exports, every event's digest. Keep it with the file, and you can later check that the file,
  or a later export of the same events, matches what Logbird produced."
- **After phase 2:** "Logbird seals each project's events into a signed checkpoint every hour. With checkpoints you keep,
  `logbird verify` detects an event changed, removed or added after it was sealed, and tells deletions by retention
  apart from any other." Always with: "Events are sealed within about an hour of arrival, and changes before that are
  not detected. Against someone who holds the instance's signing key, a checkpoint shows a change only against copies
  you or a third party kept."
- **After phase 3:** "tamper-evident" is acceptable only with its qualifier: "tamper-evident from the moment an event is
  sealed, against the checkpoints you keep". The comparison row "Tamper evidence: None" becomes that sentence.

Never claim: tamper-proof, immutable storage, WORM, unalterable, "cannot be changed", certified, legally admissible,
compliant with a named regulation, that a record proves who sent it or that its content is true, coverage of events
received before sealing started, or blockchain.

## 9. Decisions for the owner

1. Approve phase 1 now, and phase 2's ClickHouse migration (salt column and `integrity_leaves`) when it is scheduled.
2. Checkpoint cadence: hourly (proposed) or every ten minutes (shorter exposure, six times the headers).
3. Cloud anchoring targets: public git repository and RFC 3161 (proposed), a transparency log, or customer-held copies
   only.
4. Legal review of the claim that a kept leaf (an occurrence time and a salted hash) is not personal data.
5. Whether masked scopes should get field-level commitments later, or stay "included, content not checkable".
