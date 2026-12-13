# Logbird contributor and agent guide
Read docs/SPEC.md first. packages/contracts is the API source of truth; change contracts and implementations together and describe changes in the PR.

Use Node 22.22.3+ (22.x), 24.15+ (24.x) or 26+ and pnpm 12.29.0. Packages use @logbird names and source-first exports. The stack is Hono, Prisma/Postgres, ClickHouse, BullMQ/Redis, better-auth and TanStack Start. Reuse packages/ui components. The shadcn styling uses UI SDK primitives. Read node_modules/@ui-sdk/react/docs/llms.txt before editing them and preserve the shared keyboard and focus behavior.

See CONTRIBUTING.md for setup and checks. AGENTS.local.md may contain private machine-specific instructions and is gitignored. Never commit credentials or personal environment configuration. Preserve existing data and other contributors' changes.

Use focused feature branches, Conventional Commits, and ready-for-review PRs. Rebase on master before handoff. Include what/why/verification and screenshots or recordings for UI changes. Do not merge your own PR. GitHub Actions runs CI on pull requests and master pushes; releases are tag-driven. The manually triggered Docker workflow builds the four release images on native amd64 and arm64 runners and the marketing site image on amd64, without pushing. A `v*` tag publishes multi-arch images to GHCR and creates the GitHub Release (see docs/releases.md).

Before handoff run pnpm install, pnpm typecheck, pnpm check, pnpm test and pnpm build. Prove service-dependent behavior against real services, using isolated fictional fixtures. Never reset a shared database.
