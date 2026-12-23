# Investigate a change and restore a field

`@logbird/investigation` answers these questions from a record's audit history:

- What caused this change, and what did it cause?
- Which other records did it touch?
- What did the record hold at a time or a version, and what is different now?
- Can a field be put back, and what would that overwrite?

It reads through the SDK's scoped reads and adds nothing to the server. It does not recreate events from before capture
started, and never writes to Logbird. Read [Read a record's whole history back](reading-history.md) first: the same rules
about windows, order, outcomes and value kinds apply here.

Run [the example](../examples/investigation) to see these cases on fictional data.

## What it will not assume

| Tempting shortcut | What happens instead |
| --- | --- |
| `outcome: success` means the change committed | Only a commit statement counts. Logbird stores `success` when no outcome was sent. |
| The later timestamp is the later version | Versions are ordered by what each says it replaced. |
| The event's timestamp is the commit time | A version is placed in time only by a stated commit time, by its links to versions that have one, or by a checkpoint. |
| Events close together, or in one operation, caused each other | Only `context.parentEventId` is a cause. A shared operation is reported as `same_operation`. |
| The event's changes belong to all its targets | The interpreter names the record. |
| A field nobody mentioned stayed the same | Only when each version says it lists all its changes. |
| An empty side means the field was not set | Only when the producer says it leaves a side out for that reason. |

## 1. Say what your events state

Logbird stores what producers send and has no commit or version field of its own. An `Interpret` function turns one
event into facts, and is where you connect your own event schema:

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
- Any text or JSON value that contains `[redacted]` is hidden. If your redaction writes something else, name it in
  `hiddenMarkers`. Otherwise it looks like a value, and a recovery could write it back.
- `createEvidence` checks each fact against its event. A record the event does not name, or a change it does not have, is
  refused and listed in `issues`.

If you control the producer, send `metadata.commit` and use the ready-made `commitMetadata` interpreter. Its fields are
documented [in the source](../packages/investigation/src/commit-metadata.ts). It is this package's convention, not part
of the Logbird event envelope.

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
earlier value is `blocked`, and a plan with a blocked field is never applied: list the fields you do want. Anything the
plan would override is a conflict with an id, such as another version that changed the same field.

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

- **Changes to the read API.** The engine takes the SDK's `AuditEvent`. If a later release adds commit or version fields
  to it, read them in an interpreter. Nothing else depends on where a fact comes from.
- **Exact change queries.** `collectEvidence` reads whole record histories. A narrower query can supply events directly to
  `createEvidence`, with a matching `ReadCoverage` entry. Mark a read of a `record` complete only if it returned every event
  of that record in its window.
- **Transactional capture.** An event that `enqueue` of [`@logbird/outbox`](../packages/integrations/outbox/README.md)
  stores exists only if its transaction committed, so its `metadata.commit` can state `committed` with the version that
  transaction wrote. `commitMetadata` reads it unchanged. `at` is then the time you give, set before the commit.
- **A change-attribution contract.** `metadata.commit` is one record per event. A contract that attributes each change to
  a record and version is planned separately. Until it exists, read several records from one event with your own
  `Interpret`; once it does, it needs an interpreter beside `commitMetadata`, not a change to the engine.
- **User interface.** The main entry point is pure and runs in a browser on events your server collected. Collecting,
  planning and executing belong on the server.

## Limits

- One investigation covers one project, tenant and environment. One plan covers one record. Restoring several together
  needs your own transaction.
- Events are read from Logbird's index. A record past the 64th target of an event is not found through that event, and an
  event with cut changes is treated as incomplete. The original payload is not read.
- Paging is not a snapshot. An event that arrives while the collector reads can be missed; collect again to include it.
- `evidenceKnownAt` uses `receivedAt`, which is not a strict sequence: an event recovered after a storage failure keeps
  its original receipt time.
- The producer's statements are taken as given. Logbird does not verify that a stated commit happened.
