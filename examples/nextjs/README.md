# Next.js App Router example

> Runs from this repository only. There is no Next.js package: copy [`src/lib/audit.ts`](src/lib/audit.ts), about 60 lines on
> top of `@logbird/sdk`. The durable part uses `@logbird/outbox`, which is not on npm.

| File | Shows |
| --- | --- |
| [`src/lib/audit.ts`](src/lib/audit.ts) | `withAudit` for Route Handlers, `actionAudit` for Server Actions, delivery with `after` |
| [`api/bookings/[id]/confirm`](src/app/api/bookings/[id]/confirm/route.ts) | An authenticated write |
| [`api/bookings/[id]/history`](src/app/api/bookings/[id]/history/route.ts) | One tenant's view of a record's history |
| [`src/app/actions.ts`](src/app/actions.ts) | The same write from a form |
| [`AGENTS.md`](AGENTS.md) | Instructions for coding agents. Copy it into your project and change the file names. |

The transaction, the job and its retries are in [`examples/booking-service`](../booking-service), which also explains what
is recorded where.

## Run it

Set the variables of [the worker](../booking-service/README.md#run-the-worker) in your shell. Start the worker first: it
creates the tables.

```sh
pnpm --filter @logbird/example-booking-service worker
pnpm --filter @logbird/example-nextjs dev
```

Open http://127.0.0.1:4730, sign in as Lina and confirm a booking, or:

```sh
curl -X POST http://127.0.0.1:4730/api/bookings/bkg_101/confirm -H 'authorization: Bearer demo-lina' -d '{"guestNote":"Late arrival"}'
curl http://127.0.0.1:4730/api/bookings/bkg_101/history -H 'authorization: Bearer demo-lina'
```

The history shows `booking.confirmed`, a failed first mail and the mail that was sent, linked to it. The note is
`[redacted]`. As `demo-omar`, of the other tenant, the first call answers 404 and the
second returns only that refused attempt.

## Good to know

- `after` delivers the events held in memory once the response is sent. It is best effort. The confirmation does not
  depend on it, because the worker delivers that one from Postgres.
- `useRequestIdHeader` and `useOperationHeader` are off, so a caller cannot choose the ids its events are grouped under.
- `serverExternalPackages` in `next.config.ts` keeps `pg` and `bullmq` out of the bundle.

`pnpm --filter @logbird/example-nextjs test` calls the Route Handlers against the Postgres and Redis of the root `.env`.
It runs `after` at once instead of after a real response.
