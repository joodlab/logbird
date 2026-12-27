# Investigate a change and restore a field

`@logbird/investigation` answers these questions from a record's audit history:

- What caused this change, and what did it cause?
- Which other records did it touch?
- What did the record hold at a time or a version, and what is different now?
- Can a field be put back, and what would that overwrite?

It reads through the SDK's scoped reads and adds nothing to the server. It does not recreate events from before capture
started, and never writes to Logbird. Read [Read a record's whole history back](reading-history.md) first: the same rules
about windows, order, outcomes and value kinds apply here.

Run [the example](../examples/investigation) to see these cases on fictional data. [Support cases](support-cases.md) use
this package on the server to keep an investigation against a ticket.

## What it will not assume

| Tempting shortcut | What happens instead |
| --- | --- |
| `outcome: success` means the change committed | Only a commit statement counts. Logbird stores `success` when no outcome was sent. |
| The later timestamp is the later version | Versions are ordered by what each says it replaced. |
| The event's timestamp is the commit time | A version is placed in time only by a stated commit time, by its links to versions that have one, or by a checkpoint. |
| Events close together, or in one operation, caused each other | Only `context.parentEventId` is a cause. A shared operation is reported as `same_operation`. |
| The event's changes belong to all its targets | The record is the one stated on the change, or the one your interpreter names. |
| Version 7 replaced version 6 | Only a stated previous version links two versions. |
| A field nobody mentioned stayed the same | Only when each version says it lists all its changes. |
| An empty side means the field was not set | Only when the producer says it leaves a side out for that reason. |

## 1. Say what your events state

Logbird stores what producers send and does not verify it. An `Interpret` function turns one event into facts. Use the
ready-made `changeAttribution`, or connect your own event schema.

### Events that state the record and commit on each change

`changeAttribution` reads `changes[].record` (`type`, `id`, `version`) and `changes[].commit` (`state`, `id`). One event can
change several records:

```jsonc
"targets": [{ "type": "folio", "id": "fol_31" }, { "type": "room", "id": "rm_12" }],
"changes": [
  { "field": "status", "before": "expected", "after": "checked_in",
    "record": { "type": "folio", "id": "fol_31", "version": 5 }, "commit": { "state": "committed", "id": "tx_900" } },
  { "field": "status", "before": "clean", "after": "occupied",
    "record": { "type": "room", "id": "rm_12", "version": 11 }, "commit": { "state": "committed", "id": "tx_900" } },
  { "field": "keycards", "after": 2 }
]
```

Each change counts only for what it states itself:

| The change states | How it counts |
| --- | --- |
| Record and commit | For that record, with that state, at that version if one is stated |
| Record only | A possible change to that record |
| Commit only | A possible change to every record the event names. A rollback counts for none of them. |
| Neither (`keycards` above) | A possible change to every record the event names |
| Something other than `metadata.commit` says | `conflicting` for the records both name, and listed in `issues` |

A possible change makes the fields it names `unconfirmed` or `unknown`. Logbird leaves out a record or commit it cannot use
and warns the sender, so here it looks as if it was never stated. A redacted id or version also counts as not stated.

These fields do not say what a version replaced, when it was committed, whether the record was created or deleted, or
whether the list names every changed field. None of that is filled in:

- Two versions stay `unordered_versions`, and a question about a time answers `time_unresolved`.
- A field is `known` at a version that states it, and `unconfirmed` or `unknown` at later ones.
- A recovery has a `history_not_linked` conflict for an approver to accept.

To state the rest, send `metadata.commit` as well. It describes one commit of one record, so it adds to the changes only
when all of them agree with it. Its fields are documented
[in the source](../packages/investigation/src/commit-metadata.ts). It is this package's convention, not part of the Logbird
event envelope. `commitMetadata` reads it alone; `changeAttribution` reads both and compares them.

If your own version scheme guarantees more, say so in your interpreter:

```ts
const interpret: Interpret = (event) =>
  changeAttribution(event)?.map((fact) =>
    // The folio service adds one to the version in every transaction.
    fact.record.type === 'folio' && fact.settlement === 'committed' && Number(fact.version) > 1
      ? { ...fact, previousVersion: String(Number(fact.version) - 1) }
      : fact,
  ) ?? myOwnEvents(event);
```

`changeAttribution` returns `null` for an event with none of these statements, so another interpreter can follow it.

### Your own event schema

```ts
import type { Interpret } from '@logbird/investigation';

const interpret: Interpret = (event) => {
  const version = event.attributes['metadata.rowVersion'];
  // This application sends booking.* events from an outbox written in the booking's own transaction.
  if (!event.action.startsWith('booking.') || version === undefined) return null;
  const record = event.targets.find((target) => target.type === 'booking');
  if (!record) return null;
  return [
    {
      record: { type: record.type, id: record.id },
      settlement: 'committed',
      statedBy: 'booking outbox',
      at: event.timestamp, // true for this producer: occurredAt is the commit time
      version,
      ...(version === '1' ? { effect: 'create' } : { previousVersion: String(Number(version) - 1) }),
      changes: 'all',
      changesComplete: true,
      omittedMeansNotSet: true,
    },
  ];
};
```

- Return `null` for an event you cannot interpret. Its changes then count as possible changes to every record it names,
  and the fields they name become `unconfirmed`. Return `[]` when it says nothing about any record.
- Leave out what the producer does not state. A committed fact without a version cannot be placed, so its fields are
  `unconfirmed`.
- When an event changes several records, return one fact for each and pick its changes by index:
  `changes: [{ index: 0, field: 'total' }]`.
- A text or JSON value is hidden when any part of it is `[redacted]` or a mask the SDKs write, such as `****1111` for a
  card. If your redaction writes something else, name it in `hiddenMarkers`. Otherwise it looks like a value, and a
  recovery could write it back.
- Use `effect: 'unknown'` when the producer does not say whether the commit created, updated or deleted the record. Left
  out, it means `update`.
- Use `settlement: 'conflicting'` when the event contradicts itself. Nothing settles such a change.
- `createEvidence` checks each fact against its event. A record that neither a target nor a change names, or a change the
  event does not have, is refused and listed in `issues`.

Statements are also compared across events. Reports of one version can each give a part of it, but not different values,
commit ids or previous versions. If events from one `source` say that one `commitId` was committed and that it was not,
all of them become `conflicting`.

## 2. Collect the evidence

```ts
const collected = await collectEvidence(reader, {
  scope: { tenant: 'biz_harbor', environment: 'production' },
  records: [{ type: 'booking', id: 'bkg_501' }],
  events: ['evt_…'], // optional starting points
});
const evidence = createEvidence({ ...collected, interpret, checkpoints });
```

Use a tenant-scoped read key, or authorize the caller for the tenant first. Every search names the tenant and
environment. Events outside them are not used.

The reads start at the key's history horizon and end at the end of the searchable range, unless you give a `range`. The
collector then follows operations, stated parents and children for up to three `rounds`, within `maxReads` (100) and
`maxEvents` (5000). Each read is reported in `evidence.reads` with its window and whether it reached the end. A read that
failed keeps the events it returned and is marked incomplete with the reason.

A related record is found, but its own history is not read until you list it in `records`.

`checkpoints` are optional field values from your own snapshots, each at a stated version. They give a starting point to
a history that begins after the record did, or bridge a missing version.

## 3. Ask

```ts
traceCause(evidence, 'evt_…'); // stated causes and effects, and why the chain stops
affectedRecords(evidence, 'evt_…'); // records, how each is related, and what is stated about it
reconstruct(evidence, booking, { time: '2026-11-02T09:12:00.000Z' }); // or { version: '3' }, or 'latest'
compareRecord(evidence, booking, { time: monday }, { time: friday }); // with the commits in between
reconstruct(evidenceKnownAt(evidence, monday), booking); // using only what had been received by then
```

Each field has one status:

| Status | Meaning |
| --- | --- |
| `known` | Stated by a commit or a checkpoint, and carried only through versions that list all their changes. |
| `hidden` | The producer recorded a change and hid all or part of the value. A checkpoint does not reveal it. |
| `unconfirmed` | The last stated value, and why it may no longer hold. |
| `conflicting` | Statements that cannot all be true, with each candidate. |
| `unknown` | No usable statement, with the reason. |

`otherFields` covers every field that is not listed. `gaps` lists what is missing: a version nobody reported, concurrent
versions, a `before` that does not match, a change whose commit was never confirmed, a time outside the window read.

A state is `complete` when all fields are known and this evidence shows no gap. It cannot reveal a commit that never
reached Logbird, so do not present it as proof that nothing else happened.

When versions are missing, pass `compareVersions` if your versions have an order. Without it, versions on the two sides of a
gap are reported as `unordered_versions`.

## 4. Restore a field

A recovery writes a new version with earlier values. It does not delete history, recreate a deleted record or undo
effects outside the record, such as an email or a payment.

```ts
const plan = planRecovery({
  evidence,
  record: booking,
  reverses: ['2'], // the mistake
  restoreTo: { version: '1' },
  current, // read now from your own store
});
const check = await executeRecovery(host, { plan, principal }); // a dry run: writes nothing
const result = await executeRecovery(host, { plan, principal, mode: 'apply', approval, acceptedConflicts: [] });
```

`planRecovery` restores the fields the reversed versions changed, or the ones you list. A field without a `known`
earlier value is `blocked`, and a plan with a blocked field is never applied: list the fields you do want.

Anything the plan would override or cannot rule out is a conflict with an id. An approver can accept the ones marked
`acceptable`:

| Conflict | `acceptable` |
| --- | --- |
| `later_change`: another version changed the field, for example a concurrent one | yes |
| `history_not_linked`, `changes_incomplete`: the history between the two versions has a gap | yes |
| `store_differs_from_history`: your store holds another value than the history says | yes |
| `unplaced_change`: a change of the field may have reached the record, or its statements conflict | no |
| `statements_conflict`: reports of one version disagree on the field, or its `before` does not match | no |

A plan with a conflict that is not acceptable is refused, also in a dry run and whatever was approved. Find out what
happened, for example by looking up the `commitId` in your database, and state it in your interpreter. This also applies
to an event that names the field and that your interpreter does not understand.

Your application supplies the `RecoveryHost`. The package has no credentials or database access. `executeRecovery` calls
it in this order and stops at the first refusal or error:

1. `authorize`: may this principal recover this record?
2. `readCurrent`: the record must still be at the version and values the plan was made for.
3. `validate`: your business rules, given the record as it would be.
4. `verifyApproval` (`apply` only): the approval must cover this plan's `digest` and the accepted conflicts. Rules such
   as "not your own plan" belong here.
5. `apply` (`apply` only): the write.

`apply` must compare `expectedVersion` in the same transaction as the write. The earlier checks are not a lock. Record
the recovery's own audit event in that transaction too. If the write fails without a clear answer, the result is
`outcome_unknown`: read the record before trying again.

The digest shows that a plan was not altered after approval. It is not a signature, so keep approvals in your own store.

## Connecting other work

- **Changes to the read API.** The engine takes the SDK's `AuditEvent`. If a later release adds fields to it, read them in
  an interpreter. Nothing else depends on where a fact comes from.
- **Exact change queries.** `collectEvidence` reads whole record histories. A narrower query can supply events directly to
  `createEvidence`, with a matching `ReadCoverage` entry. Mark a read of a `record` complete only if it returned every event
  of that record in its window.
- **Transactional capture.** An event that `enqueue` of [`@logbird/outbox`](../packages/integrations/outbox/README.md)
  stores exists only if its transaction committed, so its `metadata.commit` can state `committed` with the version that
  transaction wrote. `commitMetadata` and `changeAttribution` both read it. `at` is then the time you give, set before the commit.
- **User interface.** The main entry point is pure and runs in a browser on events your server collected. Collecting,
  planning and executing belong on the server.

## Limits

- One investigation covers one project, tenant and environment. One plan covers one record. Restoring several together
  needs your own transaction.
- `collectEvidence` finds a record's events by their targets. An event that names the record only on a change is used when
  another read returns it, but is not found by the record's own read. List every changed record in `targets`.
- Events are read from Logbird's index. A record past the 64th target of an event is not found through that event, and an
  event with cut changes is treated as incomplete. The original payload is not read.
- Paging is not a snapshot. An event that arrives while the collector reads can be missed; collect again to include it.
- `evidenceKnownAt` uses `receivedAt`, which is not a strict sequence: an event recovered after a storage failure keeps
  its original receipt time.
- The producer's statements are taken as given. Logbird does not verify that a stated commit happened.
