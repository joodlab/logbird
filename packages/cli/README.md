# Logbird CLI

`logbird init` plans the Logbird setup of a TypeScript application. `logbird coverage` lists the writes in its code, says
which of them record an event, and fails a pull request that adds one that does not. To run Logbird itself, see
[Operate an installation](#operate-an-installation).

`init` and `coverage` read files and nothing else. They never import or run your code, open a network connection, need a Logbird
key or read `.env` files. **An `instrumented` result means the code contains the call. It does not mean that an event
arrived**: see [Code and delivered events](#code-and-delivered-events).

## Install

The CLI is not in a release yet, on npm or on GitHub. Build the tarballs from a checkout of this repository and commit
the CLI to your application:

```sh
pnpm install
node scripts/npm-release-assets.mjs pack .tmp/npm
mkdir -p /path/to/your-app/vendor/logbird
cp .tmp/npm/logbird-cli-X.Y.Z.tgz /path/to/your-app/vendor/logbird/
cd /path/to/your-app
pnpm add --save-dev ./vendor/logbird/logbird-cli-X.Y.Z.tgz
```

Install the packages that `init` names from the same folder, with the
[tarball instructions](https://github.com/joodlab/logbird/blob/master/docs/integrating-a-backend.md#install-from-tarballs).
npm does not have their unreleased versions, and has never had `@logbird/prisma`.

It needs Node 22.18 or later in 22.x, or 24.11 or later. Your application can run on another version.

## Set up an application

```sh
pnpm logbird init            # the plan, writes nothing
pnpm logbird init --show     # the plan with the content of every file
pnpm logbird init --write    # creates the files
```

Run it in the application's folder, or at the root of a pnpm, npm or Yarn workspace to plan every application. Use
`--app <folder>` to pick one.

Init only creates files. It never changes or replaces one that exists, and it lists the edits to your own code, with
their file and line, for you to make. Run it again to see what is left.

| File | Purpose |
| --- | --- |
| `logbird.config.json` | What to scan, and the declared exclusions |
| `src/logbird/privacy.json` | What may be recorded of each Prisma model and field |
| `src/logbird/client.ts` | The SDK client. It stays off until both environment variables are set |
| `src/logbird/actions.ts` | The typed catalogue of actions, with suggested names |
| `src/logbird/hono.ts` | The middleware, and `auditFor(c)` for handlers |
| `src/logbird/worker.ts` | `auditForJob(job)` for BullMQ processors |
| `src/logbird/prisma.ts`, `prisma-models.ts` | The Prisma extension, with its policy read from `privacy.json` |
| `src/logbird/actions.test.ts` | Checks the names, the privacy rule and what is sent, against a local server |

Files for a framework appear only when the application uses it. Without a `tsconfig.json`, init writes the two JSON files.

### Classify the fields

Init suggests a class where a name or type shows one. It marks the rest `unclassified`, for a person to decide.

| Class | Recorded by the generated setup |
| --- | --- |
| `safe` | Yes, with its value |
| `personal` | No |
| `secret` | No |
| `unclassified` | No, and `coverage --ci` fails when a new one appears |

A write that changes only fields that are not `safe` is still recorded, without naming the field. A model's primary key
is always recorded, because it identifies the event's target. Set `"capture": "skip"` and a `reason` for a model whose
key must stay out, and `"capture": "summary"` to record writes without fields.

These classes control Prisma capture. What you pass to `auditFor(c)` yourself is covered by the
[SDK's redaction](https://github.com/joodlab/logbird/blob/master/packages/sdk/README.md#redaction).

## Check coverage

```sh
pnpm logbird coverage                    # the report
pnpm logbird coverage --write-baseline   # accept today's state
pnpm logbird coverage --ci               # fail when it got worse
```

| Status | Meaning |
| --- | --- |
| `instrumented` | A call that records an event can be reached from the handler, or the model is written through the Logbird extension |
| `missing` | The code was read to the end and has no such call, or a write goes around the extension |
| `unknown` | Part of the code could not be followed. The report says which part |
| `excluded` | Declared in `logbird.config.json`, or a skipped model, with its reason |
| `no-writes` | A model that no scanned code writes |

`--ci` compares with `logbird.baseline.json`, so existing gaps do not block a pull request. It fails for:

- `missing_coverage`: a write that is new, or was not `missing` before, and records nothing
- `coverage_lost`: a write that was `instrumented` and no longer is
- `unclassified_field`: a new field or model that the privacy file does not classify
- `unconfigured_app`: an application without a `logbird.config.json`

New `unknown` items are printed and do not fail. Add `--strict` to fail on them too (`new_unknown`).

The exit code is 0 for success, 1 for a failed comparison and 2 when the command could not run. `--json` prints the same
report for other tools, with `"evidence": "static-code-inventory"` and `"deliveredEvents": "not-checked"`.

### Exclude a write

Use the name from the report. The reason is required and appears in every report. A name that matches nothing is reported.

```json
{ "exclude": [{ "item": "route POST /healthz", "reason": "A probe, which changes no business record." }] }
```

### In CI

[`logbird-coverage.yml`](https://github.com/joodlab/logbird/blob/master/examples/cli-bookings/ci/logbird-coverage.yml) is a
reusable GitHub Actions workflow. It needs no Logbird key, services or Docker.

## What it reads

- **Hono**: `post`, `put`, `patch`, `delete`, `all`, `on` and `openapi` routes, through `route()`, `basePath()`, chained
  calls and route factories. Hono `mount()` is listed as unknown.
- **Prisma**: the models of the schema, writes through a client or a transaction, nested writes and raw SQL. The extension
  does not capture nested writes, so their model is `missing`, and raw SQL is listed as unknown.
- **BullMQ**: every `new Worker()` with its processor. A processor that runs from a file is unknown.
- **Logbird calls**: `c.var.audit`, `typedAudit`, `jobAudit`, `client.track` and writes inside `withPrismaAudit`, followed
  through functions, classes, imports, `tsconfig` paths and workspace packages.

TanStack Start, Nuxt, Next.js, Express, Fastify, Koa, NestJS, tRPC, Drizzle and other job runners are detected and listed
as unknown. Their writes are not read.

### Limits

- A call counts when it can be reached. Whether it runs on every path, after the commit and with the right content is for
  tests and review.
- Any one recorded event makes a route `instrumented`. Removing one of two calls is not reported.
- Libraries are not read. A write made inside one, such as by an authentication library, is not listed.
- Test files, build output, `generated` folders and hidden folders are not read.
- Literals that look like credentials are printed as `[redacted]`. This is a safety net for route, queue and action names,
  not a secret scanner.

## Code and delivered events

Coverage answers "would this code record it?". Only your project can answer "did it arrive?". An event can be missing
although the code is `instrumented`: the environment variables are unset, the key is wrong, delivery failed, or the path
never ran. After a deployment, make one of the listed writes and look for its action in Explorer. The Setup page shows
when the first events arrive. In production, watch `onError` and `onDrop` in `src/logbird/client.ts`.

The [booking example](https://github.com/joodlab/logbird/tree/master/examples/cli-bookings) has a test for each half.

## Operate an installation

`logbird dev`, `doctor`, `backup`, `restore`, `preflight` and `benchmark` work in a checkout of the Logbird repository. They
connect to your services and print a plan until you add `--execute`. See
[Operator commands](https://github.com/joodlab/logbird/blob/master/docs/operator-commands.md).
