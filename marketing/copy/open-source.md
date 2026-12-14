---
title: Open source — Logbird
description: Logbird is MIT-licensed. API, console, worker, SDK and integrations live in one repository, which opens publicly soon. <!-- when WEB_GITHUB_PUBLIC=true: "…in one repository on GitHub." -->
path: /open-source
---

Page text renders from `apps/www/src/content/open-source.ts`; edit it there. This file is the brief: jobs, sources and owner notes.

# Open source

## hero

- **id:** `hero`
- **eyebrow:** Open source
- **heading (H1):** The product is MIT-licensed.
  <!-- source: LICENSE. Covers the API, console, worker, SDK and integrations; experiments/forge carries its own
  Apache-2.0 LICENSE, so never claim "all of it". -->
- **body:** The product is MIT-licensed: the API, the console, the retention worker, the SDK and the integrations, all
  in one repository. You can read the code, run it, change it and ship it in your own product. Experimental folders may
  carry their own licence; each one says so.
  <!-- source: LICENSE (MIT). Its copyright line names the publisher: owner-gated (WEB_ORG_NAME), not quoted on the site until approved -->
- **cta:** Source on GitHub — coming soon (disabled button, no link) · Self-host it → `/self-hosting`
- **small print:** The repository opens publicly soon. Until then, the code isn't public. Private build only: the public
  build shows no small print here.
- **visual:** a LICENSE card: "MIT License", the copyright line only once the publisher name is approved (`WEB_ORG_NAME`,
  pending the owner), the licence's first sentence (truncated),
  and four checks: Read it · Run it · Change it · Ship it in your product.

## in-the-repo

- **id:** `repo`
- **eyebrow:** What's in the repository
- **heading:** One repository, one codebase.
- **table:**

  | Path | What it is |
  | --- | --- |
  | `apps/server` | The API: ingest and read on `/v1`, the console API on `/api`, OpenAPI and a Scalar reference. Hono on Node. |
  | `apps/app` | The console. TanStack Start and React. |
  | `apps/worker` | The retention worker: hourly purges and housekeeping. BullMQ on Redis or Dragonfly. |
  | `apps/email` | Previews for the sign-in and invitation email templates. |
  | `packages/contracts` | The API's request and response schemas. The source of truth for the API. |
  | `packages/clickhouse` | ClickHouse client, migrations, query builder and query-language parser. |
  | `packages/database` | Postgres schema (Prisma): workspaces, projects, keys, saved views. |
  | `packages/auth` | Email one-time-code sign-in and workspaces, on better-auth. |
  | `packages/sdk` | `@logbird/sdk`: the TypeScript client. No dependencies. |
  | `packages/integrations/*` | `@logbird/hono`, `@logbird/tanstack-start`, `@logbird/vue`, `@logbird/nuxt`. |
  | `packages/ui` | The console's design system. |
  | `packages/seed` | A generator of fictional hotel-booking data, sent through the public API. |
  | `examples/*` | Small runnable examples for each integration. |

  <!-- source: docs/SPEC.md §2; ls apps packages examples -->
- **visual:** none

## contributing

- **id:** `contributing`
- **eyebrow:** Contributing
- **heading:** How to contribute.
- **body:** Contributions follow `CONTRIBUTING.md`. <!-- private build: "Once the repository is public, contributions follow…" --> In short: the Node and pnpm versions in `package.json`,
  focused branches, Conventional Commits, and pull requests that explain what changed, why, and how it was verified.
  UI changes include screenshots. Tests use fictional data only. Maintainers merge.
  <!-- source: CONTRIBUTING.md; AGENTS.md -->
- **checklist (from the body):** The Node and pnpm versions in package.json · Focused branches and Conventional Commits · Pull requests that
  explain what changed, why, and how it was verified · Screenshots for UI changes · Fictional data only in tests ·
  Maintainers merge.
- **bullets:**
  - API changes start in `packages/contracts`. The server and console change in the same pull request.
  - GitHub Actions runs the checks on every pull request and push to master. A `v*` tag builds the release images for
    amd64 and arm64 and publishes them to GHCR.
- **visual:** none

## conduct

- **id:** `conduct`
- **eyebrow:** Code of conduct
- **heading:** Be kind and constructive.
- **body:** The project follows the Contributor Covenant, version 2.1. Report conduct issues through the private
  channel described in `SECURITY.md`.
  <!-- source: CODE_OF_CONDUCT.md -->
- **visual:** none

## security

- **id:** `security`
- **eyebrow:** Security reports
- **heading:** Found a vulnerability? Tell us privately.
- **body:** Don't open a public issue. Email <security contact>. <!-- WEB_SECURITY_EMAIL, no default; while it's unset,
  SECURITY.md's wording: ask the maintainers for a private channel through the contact form. --> Include the affected version, a reproduction with fictional data, and the impact. We coordinate the fix and the
  disclosure with you privately. We don't offer a response-time SLA yet.
  <!-- site rule: the site names only the security email, never a GitHub reporting flow -->
  <!-- source: SECURITY.md -->
- **cta:** Security and data handling → `/security`
- **visual:** none

## versions

- **id:** `versions`
- **eyebrow:** Versions
- **heading:** Where the project is today.
- **body:** The supported line is `<supported line>`, and the latest release is `<latest release>`,
  with Docker images on GHCR for amd64 and arm64. The SDK and the integrations share the platform's version. `@logbird/sdk`, `@logbird/hono`, `@logbird/vue`, `@logbird/nuxt` and `@logbird/tanstack-start` are on npm.
  <!-- the same sentence in the public and the private build. With no release in the
  list, the first sentence is "Nothing has been released yet." and the images cell shows "—". -->
  <!-- source: the release list (apps/www/src/lib/releases.ts, `supportedLine` and `latestRelease`); packages/*/package.json share the platform version; the five packages verified public on npm by the maintainer, 2026-12-14 (@logbird/prisma and the .NET packages are not published) -->
- **facts panel:** Supported line — `<supported line>` · Latest release — `<latest release>` · Docker images — GHCR · npm packages —
  5.
- **cta:** Read the changelog → `/changelog`
- **visual:** none
