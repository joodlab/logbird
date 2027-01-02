import type { Release } from './releases';

/**
 * The published releases as of the last `pnpm --filter @logbird/www releases:sync`. The build prefers the live GitHub
 * list and only falls back to this when GitHub can't be reached; refresh it after each release so that fallback, and
 * the tests, stay current. Generated: edit by re-running the sync, not by hand.
 */
export const snapshotReleases: Release[] = [
  {
    version: '0.7.1',
    date: '2027-01-02',
    highlights: [
      'Owners can download a whole workspace as one ZIP under **General** in **Workspace settings**: events with original payloads, settings, saved views, members and workspace activity. (#461)',
      'Sign-in codes are limited for each email address across API replicas: 10 requests per hour, 30 per day and 20 verification attempts per hour. (#463)',
      'Operators get scheduled offline Compose backups that a separate recovery host verifies, an external monitor with a static status page, and a rehearsal that removes deleted workspaces and accounts again from a restored backup. All three run from a checkout. (#458, #459, #460)',
    ],
  },
  {
    version: '0.7.0',
    date: '2026-12-27',
    highlights: [
      'Search for a field and its value on the same change with `change.after:status:PUBLISHED` and `change.before:status:DRAFT`. Each change can also state which record it belongs to and whether it was committed. Queries that used these two names for attributes need an `attr.` prefix. (#410)',
      'New TypeScript packages store an event in the transaction of the change it describes (`@logbird/outbox`), rebuild what a record held (`@logbird/investigation`), show history inside your product (`@logbird/embed`) and find writes in your code that record no event (`@logbird/cli`).',
      "Projects can have alert rules, support cases, signed exports and two-person export approval. Owners can read their workspace's usage and delete a workspace with all its events.",
    ],
  },
  {
    version: '0.6.0',
    date: '2026-11-29',
    highlights: [
      'Logbird derives browser, OS and device from incoming user agents. Install a local GeoIP database to add location from an IP address, and search or facet on the stored client and location fields. (#431)',
      'Capture richer audit trails with request and job context, request summaries, record diffs and action catalogues in the TypeScript and .NET SDKs. The new `@logbird/prisma` extension captures committed top-level writes on Prisma 6 and 7. (#433, #435, #440)',
      'Both SDKs redact recognizable credentials and payment-card numbers inside strings before sending events. (#434)',
    ],
  },
  {
    version: '0.5.0',
    date: '2026-11-28',
    highlights: [
      'Hourly retention lets ingest continue while ClickHouse applies deletes. Readers see expired events disappear while the deletes are applying, and project Settings shows when the run is preparing, finishing or complete. (#296)',
      'Release automation can publish the TypeScript SDK and integrations to npm through opt-in trusted publishing. GitHub Releases still attach the verified tarballs and checksums. (#423)',
    ],
  },
  {
    version: '0.4.1',
    date: '2026-11-26',
    highlights: [
      "The console shows recorded field changes in record, actor and tenant histories. Queries can search change values (`changes.before`, `changes.after`) and the support person's name (`impersonator.name`), and Logbird keeps the JSON kind of each change value.",
      "Every search, facet and export says which time window it read, and `GET /v1/project` tells a read key how far back its history reaches. TypeScript trails built with `trailQuery` must name their window, and `iterateAuditTrail` reads every page of one. A new guide, Read a record's whole history back, shows how to put these together.",
      'The TypeScript SDK redacts common secret keys by default, accounts for every event through `flush()` and `shutdown()`, and refuses redirects. The GitHub Release attaches the TypeScript packages as tarballs with a `SHA256SUMS` file.',
    ],
  },
  {
    version: '0.3.0',
    date: '2026-11-24',
    highlights: [
      'Logbird delivers signed webhooks for matching audit events. Project owners and admins can manage endpoints, rotate signing secrets, send test pings, inspect delivery attempts and resend completed deliveries.',
      'The .NET SDK can mint viewer tokens, query facets and stream exports for scoped reads.',
      'Scoped reads with the `actor_email` mask now protect addresses recorded in actor names across event results, facets and search.',
    ],
  },
  {
    version: '0.2.1',
    date: '2026-11-22',
    highlights: [
      'Jump to (Ctrl K) finds an entity by its id: the exact id leads the list, a record is found by its bare id (`article_27_2` for `article:article_27_2`), and "Search events for" runs the id query instead of free text.',
      'For a recognized entity ID entered as a single free-text term, the explorer\'s empty state offers the ID query. Otherwise, it offers "Search all time" when the all-time check finds matches outside the selected range.',
      'The console forwards `/pricing` and `/use-cases` to the marketing site when one is configured.',
    ],
  },
  {
    version: '0.2.0',
    date: '2026-11-22',
    highlights: [
      "Show each customer only its own audit trail: tenant-scoped read keys and short-lived viewer tokens (15 minutes by default) read one tenant's (or one record's) events through search, event detail, counts grouped by a field and export. The server enforces the scope, and ClickHouse enforces the tenant as well when the restricted query user is configured.",
      "Stored events are exact: 64-bit ids and long decimals keep every digit, a record's history matches its type and id on the same target, and a slow total count no longer fails a search.",
      'Breaking for some saved queries and API filters: `record:` now selects one record (to search a custom attribute named `record`, write `attr.record:`), `\\*` and `\\r` are now escapes, and numeric attribute values are indexed under one spelling. Read the Breaking changes section of CHANGELOG.md for 0.2.0 before upgrading.',
    ],
  },
  {
    version: '0.1.3',
    date: '2026-11-22',
    highlights: [
      'The first published release that carries the 0.1.2 changes. 0.1.2 was tagged, but its server, worker and migrate images were never published and it has no GitHub Release; upgrade from 0.1.1 straight to 0.1.3 with the upgrade notes.',
      'Release images for arm64 are now built on native runners, and a published version is checked to contain both linux/amd64 and linux/arm64 before the `latest` and `0.1` tags move to it.',
    ],
  },
  {
    version: '0.1.1',
    date: '2026-11-10',
    highlights: [
      "Serve the Logbird website on the console's origin: set `LOGBIRD_SITE_URL` and signed-out visitors get the site while signed-in users keep the console; self-hosted installs are unchanged.",
      'Generate release notes with changelogithub, with a Breaking changes section and a strict human-only contributor list that never credits AI agents or bots.',
      "Publish a privacy policy and terms of service for Logbird Cloud's early access; the access form links them and accepts privacy requests.",
    ],
  },
  {
    version: '0.1.0',
    date: '2026-11-09',
    highlights: [
      'Capture activity with the event ingest API and TypeScript SDK, including batching, retries and immutable event IDs.',
      'Search and follow live events in the console, inspect actors and targets, export results, and enforce project retention.',
      'Self-host with Compose or Coolify using versioned images, SMTP sign-in and restricted signups for your team.',
    ],
  },
];
