# Logbird CLI example

A fictional booking service with Hono, Prisma and BullMQ, set up with [`logbird init`](../../packages/cli/README.md). The
files in `src/logbird` were generated and then edited: the actor comes from the session, the actions have business names
and every field is classified.

From the repository root:

```sh
pnpm install
pnpm --filter @logbird/example-cli-bookings run setup      # generates the Prisma client
pnpm --filter @logbird/example-cli-bookings coverage       # compares the code with logbird.baseline.json
pnpm --filter @logbird/example-cli-bookings test
```

- `PUT /api/bookings/:id/notes` is a known gap that the baseline accepts. Its row change is recorded, but not who made it.
- `model RoomNight` is excluded with a reason. Nights are created inside a booking's write, which the Prisma extension does
  not capture, so the route records `booking.nights_reserved`.
- [`test/coverage.test.ts`](test/coverage.test.ts) adds an unrecorded route and an unclassified field to a copy, and shows
  that the check fails.
- [`test/delivery.test.ts`](test/delivery.test.ts) runs the application and compares the events it sends with the
  inventory. It is skipped unless `LOGBIRD_EXAMPLE_DATABASE_URL` names a PostgreSQL server where it may create a database.
  It creates its own and drops it. A local server stands in for Logbird.
- [`ci/logbird-coverage.yml`](ci/logbird-coverage.yml) is the reusable workflow for your repository.

`src/session.ts` takes the user from a header and authenticates nobody. Do not copy it.
