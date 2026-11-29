# Postgres regression suite

Use the shared local Postgres with the Logbird namespace connection in the
root `.env`. The tests create a unique scratch database, verify the active
connection, and drop the scratch database when they finish. Run from the
repository root after installing the workspace.

For Prisma 7, copy `schema.prisma` from this directory into an ignored
workspace child such as `.tmp/prisma-audit-v7`. Generate with the workspace's
Prisma CLI using `pnpm exec prisma generate --schema <copied-schema>`. For
Prisma 6, install `prisma@6.19.3` and `@prisma/client@6.19.3` in a separate
ignored npm directory. Copy the schema there, change the generator provider
to `prisma-client-js` and add `url = env("DATABASE_URL")` in the datasource.
Generate with that directory's Prisma CLI. Generation needs no database changes.

Point `LOGBIRD_PRISMA_TEST_CLIENT` at the generated `client.ts` (Prisma 7) or
`index.js` (Prisma 6), and set `LOGBIRD_PRISMA_TEST_MAJOR` to `7` or `6`.
Run each version with the following command.

```sh
node --env-file=.env --import tsx --test packages/integrations/prisma/test/postgres.mjs
```
