# Transactional outbox example

A fictional hotel confirms two bookings with Prisma. One card is declined, so that booking and its audit event roll
back together. A BullMQ worker then delivers the event of the other booking, and the example compares what was sent
with what Logbird stored.

You need a running Logbird, a Postgres database and Redis or Dragonfly. Set these in your shell, never in a commit:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | A development Postgres. The example creates its own schema, `logbird_outbox_example`. |
| `REDIS_URL` | A development Redis or Dragonfly. The queue uses the prefix `{logbird-outbox-example}`. |
| `LOGBIRD_ENDPOINT` | For example `http://127.0.0.1:4601` |
| `LOGBIRD_INGEST_KEY` | An ingest key of a disposable project |
| `LOGBIRD_READ_KEY` | Optional. A read key of the same project, for the comparison |

From the repository root:

```sh
pnpm --filter @logbird/example-transactional-outbox demo
```

```text
Garden booking rolled back: card declined
Bookings stored: 1
Before the worker starts: ok, 1 pending (1 never sent), 0 rejected
After the drain: ok, 0 pending (0 never sent), 0 rejected
Compared with Logbird: { checked: 1, matched: 1, missing: [], expired: [], different: [], unverifiable: [] }
```

Stop Logbird and run it again to see the event stay pending and the example exit with status 1. Start Logbird and run
it once more: both events arrive.

To run it outside this repository, copy the folder and replace each `workspace:*` with a
[tarball built from this checkout](../../docs/integrating-a-backend.md#install-from-tarballs): neither
`@logbird/outbox` nor the SDK entry point it needs is in a release yet. Keep `ioredis`. BullMQ 6 connects through it and
does not install it.

`DROP SCHEMA logbird_outbox_example CASCADE` removes what the example stored in Postgres.
`prisma.config.ts` shows how an application that keeps the table in `public` stops `prisma migrate` from dropping it.
