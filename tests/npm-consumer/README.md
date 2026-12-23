# npm consumer check

Two applications outside the pnpm workspace (npm, each with its own `package-lock.json`) install the **packed**
tarballs, never the workspace sources, and check them the way a user would.

- **`tests/npm-consumer`** covers `@logbird/sdk`, `@logbird/hono`, `@logbird/prisma`, `@logbird/outbox`,
  `@logbird/investigation`, `@logbird/cli`, `@logbird/agents` and `@logbird/mcp`:
  - type-checks with `strict`, `exactOptionalPropertyTypes` and `skipLibCheck: false` (so the published declarations are
    checked too), under TypeScript 6.0 and 7.0, with `nodenext` and `bundler` resolution;
  - runs `src/main.ts` on Node against an in-process stand-in for the Logbird server: capture through the client and the
    Hono middleware, `createAudit`, a read with `trailQuery`, webhook signing and verification, client-level redaction,
    and redaction's identity rule. It repeats the delivery and acknowledgement checks with a separate copy of
    the packed SDK for the application and the Hono adapter.
  - runs `src/prisma.ts` to check the packed Prisma extension hook and request scope;
  - runs `src/durable.ts`: an event stored by the outbox, sent with `@logbird/sdk/delivery`, read back and used by
    `@logbird/investigation` to rebuild the record. The database and server are stand-ins;
  - runs `src/agents.ts`: an agent run recorded with `@logbird/agents`, summarized from the stored events, then read by an
    MCP client through the installed `logbird-mcp` command. The server is a stand-in;
  - runs `no-peers.mjs`: the outbox, investigation, embed and SDK tarballs installed offline into an empty application,
    without `bullmq`, `react` or `vue`. Every entry point that needs none of them loads, the others name the missing
    package, and `dist/standalone.js` registers its element;
  - runs `cli.mjs`: the installed `logbird` command plans and writes the setup of a small Hono, Prisma and BullMQ
    application. The files it wrote are type-checked under both TypeScript versions, their own test is run, and
    `coverage --ci` passes until a route is added that records nothing. Skipped on Node 20, which the CLI does not support.
- **`tests/npm-consumer-adapters`** covers `@logbird/vue`, `@logbird/nuxt`, `@logbird/tanstack-start`,
  `@logbird/embed` and `@logbird/outbox/bullmq`. It type-checks `src/` under TypeScript 6.0 and 7.0 (`skipLibCheck: true`, since the
  frameworks' own declarations are not ours to fix), at the framework versions tested today.
- Both regenerate the public API reports in their `api/` folder with API Extractor, from the installed declarations, and
  fail when they differ from the committed ones. A changed report in a PR diff is a change to the public surface.

Run it from the repository root:

```sh
node tests/npm-consumer/run.mjs                      # pack, install, type-check, run, compare the API reports
node tests/npm-consumer/run.mjs --update-api         # the same, then write the new reports into api/
node tests/npm-consumer/run.mjs --hono=floor         # the lowest hono @logbird/hono's peer range admits
node tests/npm-consumer/run.mjs --hono=locked        # the hono package-lock.json pins (no registry lookup)
node tests/npm-consumer/run.mjs --hono=latest        # the newest hono it admits (or --hono=<version>)
node tests/npm-consumer/run.mjs --project=adapters   # the framework type checks and reports
```

CI (`.github/workflows/npm-tarballs.yml`, called by `npm-packages.yml` on pull requests and by `release.yml` on a tag)
packs the twelve packages once with `scripts/npm-release-assets.mjs`, which checks the tarballs with
`scripts/check-npm-packages.mjs`, then runs the first project on Node 20.20.2 and 22.23.5 with the floor, the locked and (pull requests and master pushes
only, never on a release tag) the latest hono, the
adapters project once, and the [release install check](../npm-release-install/README.md). A release attaches exactly
those tarballs. If a floor stops passing, raise the floor in the package's `peerDependencies`; do not skip
the test.
