# Investigation example

Harbor House, a fictional hotel, finds a booking total of 54 instead of 540. The example traces it to a rate import,
finds the other booking the import repriced, rebuilds the records involved, and restores one booking through the hotel's
own checks.

From the repository root, after `pnpm install`:

```sh
pnpm --filter @logbird/example-investigation start
```

It needs no services: `fixture-server.ts` answers the SDK's reads in the same process, using the server's own event
normalizer and query parser.

| In the day's events | What the output shows |
| --- | --- |
| A tablet sends an edit hours late | The rate as known before it arrived (version 2 missing, `minStay` unconfirmed) and as known now |
| A channel secret is recorded as `[redacted]` | `hidden by the producer`, never a value |
| The import's first attempt is rolled back, the second commits | Only the second changes the rate |
| One commit is reported twice | One version with two sources |
| Two nodes edit a room block at once | `held` is conflicting, `floor` is still known |
| A refund is denied | It changes nothing |
| A write is never acknowledged | The guest's phone is unconfirmed |
| Another hotel has a booking with the same id | It is never read |
| Recovery | A dry run, refusals (wrong hotel, no approval, own approval), a rollback, one commit, and a refused repeat |
| A second booking was edited again and invoiced | Its recovery has a conflict to accept, and the hotel's own rule refuses it |
| One check-in changes a folio and a room, stated on each change | Each record gets its own changes and version. `keycards`, which names no record, stays open for both |
| A change says it was committed, the event's metadata says it was rolled back | Neither is used, and nobody can approve a recovery of that field |
| The folio's versions do not say what they replaced | Its balance is restored once an approver accepts `history_not_linked` |
| A card guarantee was partly redacted | It cannot be restored |

`hotel.ts` is the application's side: its store, permissions, approvals and rules. `scenario.ts` holds the events and
`investigate.ts` the calls.

## Against a real server

Set these to a disposable project. The example sends its fictional events there, dated within the last day, under a new
tenant id for each run:

```sh
LOGBIRD_URL=http://127.0.0.1:4601 LOGBIRD_INGEST_KEY=lb_ingest_... LOGBIRD_READ_KEY=lb_read_... \
  pnpm --filter @logbird/example-investigation start
```

It does not delete them afterwards.
