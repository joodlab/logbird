# The application behind the Next.js and NestJS examples

> Runs from this repository only: its packages use `workspace:*` versions.

A fictional hotel with two tenants, in plain TypeScript with `pg` and BullMQ. [`examples/nextjs`](../nextjs) and
[`examples/nestjs`](../nestjs) add only what their framework needs.

| File | Shows |
| --- | --- |
| [`src/audit.ts`](src/audit.ts) | Identity from the verified session, and the one list of fields a history may show |
| [`src/hotel.ts`](src/hotel.ts) | `confirm`: the change and its event in one transaction, then the job. `sendConfirmation`: retries linked to the request |
| [`src/sessions.ts`](src/sessions.ts) | Fictional sign-in: the tokens `demo-lina` (Azure Hotels) and `demo-omar` (Cedar Inn) |

## What is recorded, and when

| What happened | Recorded | Why there |
| --- | --- | --- |
| A booking was confirmed | In its transaction, through the outbox | It must exist if the change does, and only then |
| The same request arrived again | Nothing | Nothing changed |
| The booking is not this tenant's | From memory, `outcome: 'denied'` | There is no transaction to join |
| Sending the mail failed | From memory, once per attempt | Nothing was written |
| The mail was sent | In the transaction that notes it, through the outbox | As for the confirmation |

Events recorded from memory can be lost in a crash. Use `outbox.enqueueStandalone` for a refusal you must be able to prove.

`commit.state: 'committed'` is stated only on changes stored with the outbox, whose event cannot exist without the commit.

## Run the worker

Set `DATABASE_URL`, `REDIS_URL`, `LOGBIRD_ENDPOINT`, `LOGBIRD_INGEST_KEY` and `LOGBIRD_READ_KEY` in your shell, for
development services and a disposable project. The example creates the Postgres schema `logbird_booking_demo` and uses the
Redis prefix `{logbird_booking_demo}`.

```sh
pnpm --filter @logbird/example-booking-service worker
```

The fictional mail provider never answers the first attempt, so every confirmation shows one retry.

`DROP SCHEMA logbird_booking_demo CASCADE` removes the stored data and starts the demo over.

`pnpm --filter @logbird/example-booking-service test` uses the Postgres and Redis of the root `.env`, in a scratch schema
and prefix that it removes. It needs no Logbird.
