# NestJS example

> Runs from this repository only. There is no NestJS package: copy [`src/audit.ts`](src/audit.ts), about 75 lines on top of
> `@logbird/sdk`. The durable part uses `@logbird/outbox`, which is not on npm.

| File | Shows |
| --- | --- |
| [`src/audit.ts`](src/audit.ts) | The middleware that captures each request, the guard that signs the caller in, `@CurrentAudit()` and `@CurrentSession()` |
| [`src/bookings.controller.ts`](src/bookings.controller.ts) | An authenticated write, and one tenant's view of a record's history |
| [`src/app.module.ts`](src/app.module.ts) | Workers and a graceful stop, tied to Nest's lifecycle |
| [`AGENTS.md`](AGENTS.md) | Instructions for coding agents. Copy it into your project and change the file names. |

The transaction, the job and its retries are in [`examples/booking-service`](../booking-service), which also explains what
is recorded where.

## Run it

Set the variables of [the worker](../booking-service/README.md#run-the-worker) in your shell. This application runs the
workers itself.

```sh
pnpm --filter @logbird/example-nestjs dev
curl -X POST http://127.0.0.1:4730/bookings/bkg_102/confirm -H 'authorization: Bearer demo-lina'
curl http://127.0.0.1:4730/bookings/bkg_102/history -H 'authorization: Bearer demo-lina'
```

The history shows `booking.confirmed`, a failed first mail and the mail that was sent, linked to it. As `demo-omar`, of the
other tenant, the first call answers 404 and the
second returns only that refused attempt.

## Good to know

- The middleware records the request when the response has closed, with its final status, also when a guard, a pipe or an
  exception filter answered. It records no error details: record those where you handle them.
- `useRequestIdHeader` and `useOperationHeader` are off, so a caller cannot choose the ids its events are grouped under.

`pnpm --filter @logbird/example-nestjs test` starts the application against the Postgres and Redis of the root `.env`.
