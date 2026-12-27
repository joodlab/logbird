# Prisma and the transactional outbox

> `@logbird/outbox` is not in a release yet, and `@logbird/prisma` 0.6.0 does not state records or commits.

A fictional hotel confirms a booking and reserves its room in one Prisma transaction. Both changes are recorded, in the
two ways Logbird offers:

| Model | Recorded by | If the process crashes right after the commit |
| --- | --- | --- |
| `Booking` | `transactionAudit`, called in [`hotel.ts`](hotel.ts), into the outbox table | The event is in Postgres and is delivered later |
| `Room` | The `@logbird/prisma` adapter, on its own | The event can be lost |

`Booking` is set to `skip` in the adapter. That is what keeps it from being recorded twice, and it also means a write to
`Booking` outside `hotel.ts` is not recorded at all. Choose the outbox for changes you must be able to prove, and route
them through one function.

The demo confirms one booking twice (the second time changes nothing and records nothing) and has a card declined on
another, which undoes the booking, the room and both events. A BullMQ worker then delivers the outbox, and the last line
compares it with what Logbird stored.

## Run it

You need a running Logbird, a Postgres database and Redis or Dragonfly. Set these in your shell, never in a commit:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | A development Postgres. The example creates its own schema, `logbird_outbox_demo`. |
| `REDIS_URL` | A development Redis or Dragonfly. The queue uses the prefix `{logbird-outbox-example}`. |
| `LOGBIRD_ENDPOINT` | For example `http://127.0.0.1:4601` |
| `LOGBIRD_INGEST_KEY` | An ingest key of a disposable project |
| `LOGBIRD_READ_KEY` | Optional. A read key of the same project, for the comparison |

From the repository root:

```sh
pnpm --filter @logbird/example-transactional-outbox demo
```

```text
sea-view: confirmed
sea-view: nothing to confirm
garden: rolled back, card declined
Before the worker starts: ok, 1 pending (1 never sent), 0 rejected
After the drain: ok, 0 pending (0 never sent), 0 rejected
Compared with Logbird: { checked: 1, matched: 1, missing: [], expired: [], different: [], unverifiable: [] }
```

Stop Logbird and run it again: the booking's event stays pending and the example exits with status 1. The room's event
is lost. Start Logbird and run it once more, and the waiting event arrives.

To run it outside this repository, copy the folder and replace `workspace:*` on `@logbird/outbox`, `@logbird/prisma`
and `@logbird/sdk` with [tarballs built from this checkout](../../docs/integrating-a-backend.md#install-from-tarballs).
No release carries what the example uses of them yet. Leave out `@logbird/tsconfig`, `typecheck` and `test`. Keep `ioredis`. BullMQ 6 connects through it and
does not install it.

`DROP SCHEMA logbird_outbox_demo CASCADE` removes what the example stored in Postgres.
`prisma.config.ts` shows how an application that keeps the table in `public` stops `prisma migrate` from dropping it.

`pnpm --filter @logbird/example-transactional-outbox run setup`, then `test`, checks the same behaviour in a scratch schema
of the Postgres in the root `.env`. It needs no Logbird.
