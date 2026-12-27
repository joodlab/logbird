/**
 * Every fact on the /compare pages, with its sources. The page text renders from here (facts) and compare.ts
 * (furniture); edit the wording here. marketing/copy/compare/*.md are the briefs: jobs, sources and owner notes.
 * Rules: official sources only, every claim about another product cites a source, anything we couldn't verify stays out
 * of the table (it's listed under `unverified`), no logos, no disparagement.
 *
 * Inline marks: `code` and **bold** (rendered by components/marketing/rich.tsx).
 */

import { GITHUB_PUBLIC } from '../env';
import { CLOUD_OPEN } from '../lib/cloud';
import { firstRelease, latestRelease, NO_RELEASES } from '../lib/releases';

/** The day every source below was last read. Change it only after rechecking them all. */
export const ACCESSED = '2026-12-23';

export const TRADEMARK_LINE =
  "All product names are trademarks of their respective owners. Logbird isn't affiliated with or endorsed by any of them.";

export interface ComparisonSource {
  /** Footnote id as written in the copy, e.g. `S5`. */
  id: string;
  title: string;
  url: string;
  /** Further official pages for the same claim. */
  also?: string[];
  accessed: string;
}

interface ComparisonRow {
  label: string;
  logbird: string;
  them: string;
  /** Sources for the claim in `them`. Logbird's column describes this repository. */
  sourceIds: string[];
}

export interface Comparison {
  slug: 'retraced' | 'workos-audit-logs' | 'pangea' | 'bemi';
  path: string;
  /** Product name as its owner writes it; used for the table column and "When to choose …". */
  name: string;
  title: string;
  summary: string;
  summarySourceIds: string[];
  note?: { kind: 'status' | 'category'; title: string; body: string; sourceIds: string[] };
  /** One-line description for the /compare index card. */
  card: string;
  /** "Fits when …" line for the /compare index. */
  fit: string;
  rows: ComparisonRow[];
  chooseThem: string[];
  chooseLogbird: string[];
  sources: ComparisonSource[];
  unverified: string;
}

const src = (id: string, title: string, url: string, also?: string[]): ComparisonSource => ({
  id,
  title,
  url,
  ...(also ? { also } : {}),
  accessed: ACCESSED,
});

/** `2026-11-22` as `22 Nov 2026`, the date style of the comparison tables, without locale data. */
const shortDate = (iso: string) => {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const [year, month, day] = iso.split('-').map(Number);
  return `${day} ${months[(month ?? 1) - 1]} ${year}`;
};

const range = (prefix: string, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => `${prefix}${from + index}`);

// Nobody can self-host before the source opens, so the cell says so until WEB_GITHUB_PUBLIC=true.
const LOGBIRD_SELF_HOST = GITHUB_PUBLIC
  ? latestRelease
    ? 'Yes: Docker Compose or Coolify, with published images'
    : 'Yes: Docker Compose or Coolify, built from source'
  : 'Docker Compose or Coolify, once the source opens';
// Licence and hosting cells follow the same availability state.
const LOGBIRD_SOURCE = GITHUB_PUBLIC ? 'MIT; source on GitHub' : 'MIT; source opens publicly soon';
const LOGBIRD_CLOUD = CLOUD_OPEN ? 'Logbird Cloud early access (invited teams)' : 'Logbird Cloud waitlist';
const LOGBIRD_HOSTING = GITHUB_PUBLIC ? `Self-hosted, MIT; ${LOGBIRD_CLOUD}` : `Self-hosted when the source opens (MIT); ${LOGBIRD_CLOUD}`;
const LOGBIRD_HOSTED_OFFERING = CLOUD_OPEN ? 'Logbird Cloud: early access for invited teams' : 'Logbird Cloud: waitlist only';
const LOGBIRD_PRICING = 'Self-host free (MIT); Cloud pricing not set';
// 0.7.0 released packages/embed as a GitHub Release tarball; npm has no @logbird/embed. Update this cell when npm lists it.
const LOGBIRD_VIEWER = GITHUB_PUBLIC
  ? 'Headless Vue helpers and embeddable history views for web pages, React and Vue (`@logbird/embed`) in the current release. `@logbird/embed` is a GitHub Release tarball, not on npm'
  : 'Headless Vue helpers and embeddable history views for web pages, React and Vue in the current release. The history views are not on npm';
const LOGBIRD_READ = '`GET /v1/events` with a project read key';
const LOGBIRD_STORAGE = 'ClickHouse for events, Postgres for metadata';

const retraced: Comparison = {
  slug: 'retraced',
  path: '/compare/retraced',
  name: 'Retraced',
  title: 'Logbird and Retraced',
  summary:
    "Retraced is an open-source audit log service from Replicated and BoxyHQ. It has an API to send events, a React viewer where your customers can search and export their own events, and an Enterprise API their IT teams can read events from. It runs on Postgres with optional Elasticsearch, and you deploy it yourself. Retraced's viewer is published on npm. Logbird's embeddable history views are in the current release, but not on npm.",
  summarySourceIds: [...range('S', 1, 4), 'S14'],
  card: 'An open-source (Apache-2.0) audit log service with an embeddable React viewer. Self-hosted.',
  fit: 'You want to embed an audit log viewer in your own React app, in a self-hosted Apache-2.0 service.',
  rows: [
    { label: 'Licence', logbird: 'MIT', them: 'Apache-2.0', sourceIds: ['S5'] },
    {
      label: 'Self-host',
      logbird: LOGBIRD_SELF_HOST,
      them: 'Yes: Docker Compose; also documented for DigitalOcean, AWS and Skaffold; the Kubernetes docs page says "Coming soon"',
      sourceIds: ['S6', 'S7'],
    },
    { label: 'Hosted offering', logbird: LOGBIRD_HOSTED_OFFERING, them: 'None found', sourceIds: ['S8'] },
    {
      label: 'Required event fields',
      logbird: 'An `action` string only; each event must fit the ingest limits',
      them: '`action` and `crud` in the API spec; the docs also list `actor` as mandatory',
      sourceIds: ['S9', 'S10'],
    },
    { label: 'Tenant field', logbird: '`tenant` (optional)', them: '`group` (optional in the API spec)', sourceIds: ['S10'] },
    {
      label: 'Search',
      logbird: 'Query language with ranges, regex and groups; guarded SQL `WHERE` mode in the console',
      them: 'GraphQL search; free text or `key:value` filters on `action`, `crud`, `received` and `actor`',
      sourceIds: ['S11', 'S12'],
    },
    {
      label: 'Retention',
      logbird: 'Per project, 7 days to 10 years; hourly permanent deletion with a preview',
      them: 'No retention setting in the documented configuration',
      sourceIds: ['S13'],
    },
    {
      label: 'Customer-facing viewer',
      logbird: LOGBIRD_VIEWER,
      them: 'Embeddable React viewer (`@retracedhq/logs-viewer`) with viewer tokens for one group. The docs say it needs a React site',
      sourceIds: ['S14'],
    },
    { label: 'Programmatic read', logbird: LOGBIRD_READ, them: 'Enterprise API (GraphQL) for end customers', sourceIds: ['S15'] },
    { label: 'Storage', logbird: LOGBIRD_STORAGE, them: 'Postgres; optional Elasticsearch; NSQ queue', sourceIds: ['S4', 'S13'] },
    { label: 'Pricing', logbird: LOGBIRD_PRICING, them: 'No pricing page found', sourceIds: ['S8'] },
    {
      label: 'Latest release',
      logbird:
        latestRelease && firstRelease
          ? `v${latestRelease.version}, ${shortDate(latestRelease.date)}; first release v${firstRelease.version}, ${shortDate(firstRelease.date)}`
          : NO_RELEASES,
      them: 'v1.13.1, 6 Nov 2024; latest commit on `main` 26 Aug 2025; not archived',
      sourceIds: ['S16', 'S17'],
    },
  ],
  chooseThem: [
    'You want a **published viewer to embed in your React app**, so customers can search and export their own events.',
    "Your customers' IT teams need a **programmatic API of their own** to pull their events.",
    'You prefer **Apache-2.0**, or you already run Postgres and Elasticsearch and want the audit log there too.',
    `You want a project with **a longer release history**. ${firstRelease ? `Logbird's first release was v${firstRelease.version}, on ${shortDate(firstRelease.date)}.` : NO_RELEASES}`,
  ],
  chooseLogbird: [
    'You want to **start with only an action name** and add recommended fields later.',
    'Your team needs an **operator console** that can follow actors, tenants, workers and records, and show operation trees with retries.',
    'You need a **retention period for each project**, a preview of what will be deleted, and permanent deletion.',
    'You want events stored in **ClickHouse**, with a SQL `WHERE` mode in the console.',
  ],
  sources: [
    src(
      'S1',
      'Repository description: "A fully open source audit logs service and embeddable UI…", brought to you by replicated.com and boxyhq.com',
      'https://github.com/retracedhq/retraced',
    ),
    src(
      'S2',
      'README: searchable, exportable record of events; Go and JavaScript clients',
      'https://raw.githubusercontent.com/retracedhq/retraced/main/README.md',
    ),
    src(
      'S3',
      'Basics: Publisher API, embedded Logs Viewer, Enterprise IT Integration API',
      'https://raw.githubusercontent.com/retracedhq/docs/main/getting-started/retraced-basics.md',
    ),
    src(
      'S4',
      'Docs overview: "Supports Postgres for now"; Elasticsearch optional',
      'https://raw.githubusercontent.com/retracedhq/docs/main/README.md',
    ),
    src('S5', 'Licence file: Apache License, Copyright 2019 Replicated, Inc.', 'https://raw.githubusercontent.com/retracedhq/retraced/main/LICENSE'),
    src(
      'S6',
      'Self-host options: Docker, DigitalOcean, AWS, Kubernetes, Skaffold',
      'https://raw.githubusercontent.com/retracedhq/docs/main/self-host/index.md',
    ),
    src('S7', 'Kubernetes page: "Coming soon"', 'https://raw.githubusercontent.com/retracedhq/docs/main/self-host/kubernetes.md'),
    src(
      'S8',
      'No hosted service or pricing found. boxyhq.com redirects to ory.com, and the Ory pricing page doesn\'t list Retraced. A 2024 Ory changelog post says "Audit logs are currently a self-hosted only feature".',
      'https://www.ory.com/pricing',
      ['https://www.ory.com/blog/changelog-saml-jackson-2024'],
    ),
    src(
      'S9',
      'Publisher API docs: mandatory `action`, `crud`, `actor`',
      'https://raw.githubusercontent.com/retracedhq/docs/main/apis/publisher-api.md',
    ),
    src(
      'S10',
      'API spec `CreateEventRequest`: required `action`, `crud`; optional `group`, `actor`, `target` and more',
      'https://raw.githubusercontent.com/retracedhq/retraced/main/swagger.json',
    ),
    src('S11', 'GraphQL search endpoints', 'https://raw.githubusercontent.com/retracedhq/docs/main/apis/graphql.md'),
    src('S12', 'Search syntax', 'https://raw.githubusercontent.com/retracedhq/docs/main/getting-started/searching-for-events.md'),
    src(
      'S13',
      'Environment variables: Postgres, Elasticsearch, NSQ, `PG_SEARCH`; no retention settings',
      'https://raw.githubusercontent.com/retracedhq/docs/main/self-host/env-variables.md',
    ),
    src(
      'S14',
      'Embedded viewer: `@retracedhq/logs-viewer`, `RetracedEventsBrowser`, viewer token for one group, export button',
      'https://raw.githubusercontent.com/retracedhq/docs/main/getting-started/embedded-viewer.md',
      ['https://registry.npmjs.org/@retracedhq/logs-viewer'],
    ),
    src('S15', 'Enterprise API', 'https://raw.githubusercontent.com/retracedhq/docs/main/exposing-retraced-data/enterprise-api.md'),
    src('S16', 'Releases: v1.13.1, published 2024-11-06', 'https://api.github.com/repos/retracedhq/retraced/releases'),
    src('S17', 'Commits: latest on `main` 2025-08-26; `archived: false`', 'https://api.github.com/repos/retracedhq/retraced/commits', [
      'https://api.github.com/repos/retracedhq/retraced',
    ]),
  ],
  unverified:
    "Who maintains Retraced today (boxyhq.com redirects to Ory, and the newest Ory post about Retraced we found is from January 2024); whether OpenSearch or the repository's Helm files are supported; any retention or deletion job outside the documented configuration; how to check the hash that the API returns for each new event; CSV export details.",
};

const workos: Comparison = {
  slug: 'workos-audit-logs',
  path: '/compare/workos-audit-logs',
  name: 'WorkOS Audit Logs',
  title: 'Logbird and WorkOS Audit Logs',
  summary:
    "WorkOS Audit Logs is a hosted service that records what users do in your product. You define a schema for each action and send events to the WorkOS API. Your customers' IT admins can view and export their events in the WorkOS Admin Portal. WorkOS can also add its own session and membership events. Events can stream to Datadog, Splunk, S3, Google Cloud Storage, Microsoft Sentinel, Snowflake or an HTTPS endpoint.",
  summarySourceIds: range('W', 1, 5),
  card: "A hosted audit log API with an Admin Portal viewer for your customers' IT admins, and streaming to SIEM tools.",
  fit: "Your customers' IT admins need a ready-made portal and SIEM streams, and you want a hosted service.",
  rows: [
    { label: 'Licence and source', logbird: LOGBIRD_SOURCE, them: 'No source code or licence published', sourceIds: ['W1', 'W2'] },
    {
      label: 'Self-host',
      logbird: LOGBIRD_SELF_HOST,
      them: "No self-host option documented. The on-prem guide covers your app calling WorkOS's cloud.",
      sourceIds: ['W6'],
    },
    { label: 'Hosting model', logbird: LOGBIRD_HOSTING, them: 'Hosted by WorkOS', sourceIds: ['W2'] },
    {
      label: 'Schema',
      logbird: 'Only an `action` string is required; nothing to register',
      them: 'Event schemas must be configured per action before you emit; metadata JSON Schema validation is optional',
      sourceIds: ['W2', 'W7', 'W8'],
    },
    {
      label: 'Required event fields',
      logbird: '`action`',
      them: '`organization_id`, `action`, `actor`, `targets`, and `context` with a `location`. `occurred_at` defaults to the time WorkOS receives the event',
      sourceIds: ['W9'],
    },
    {
      label: 'Search',
      logbird: 'Query language and guarded SQL `WHERE` mode in the console',
      them: 'Filter by actors, events, targets and dates in the Dashboard and Admin Portal',
      sourceIds: ['W1', 'W2'],
    },
    {
      label: 'Export',
      logbird: 'CSV or JSONL from the explorer and the API',
      them: "CSV through the Dashboard and the API. Each export covers one organization and at most 31 days, within the organization's retention period",
      sourceIds: ['W2', 'W10'],
    },
    {
      label: 'Streaming to SIEM',
      logbird: 'No built-in SIEM connectors; signed webhooks to public HTTPS endpoints',
      them: 'Log Streams to seven destination types',
      sourceIds: ['W5'],
    },
    {
      label: 'Retention',
      logbird: 'Per project, 7 days to 10 years; can be lowered, with a preview and permanent deletion',
      them: "Per organization. 30 days by default, up to 10 years. It can be raised, and lowering it isn't supported",
      sourceIds: ['W2', 'W11'],
    },
    { label: 'Customer-facing viewer', logbird: LOGBIRD_VIEWER, them: 'Admin Portal: view and export events', sourceIds: ['W3'] },
    {
      label: 'Programmatic read',
      logbird: LOGBIRD_READ,
      them: "Export API; Widgets GraphQL API to search one organization's events",
      sourceIds: ['W10', 'W12'],
    },
    {
      label: 'Pricing',
      logbird: LOGBIRD_PRICING,
      them: `Listed on ${longDate(ACCESSED)}: $99 a month per million events stored, and $125 a month per SIEM connection`,
      sourceIds: ['W1'],
    },
  ],
  chooseThem: [
    "Your customers' **IT admins need to view and export their own audit logs** in a ready-made portal.",
    'You need **built-in streams** to Datadog, Splunk, Sentinel, S3 or the other listed destinations.',
    'You want **strongly typed events**, validated against a schema for each action.',
    'You want a **hosted service**, and you already use WorkOS for other features.',
  ],
  chooseLogbird: [
    'Your audit data must **stay on your own servers**, or you want to read and change the code.',
    'You want to **start sending without defining schemas first**, and add fields over time.',
    'Your team needs an **operator console**: search with a query language or SQL, entity pages, operation trees, workers and retries.',
    'You need to **lower retention** as well as raise it, and see what will be deleted first.',
  ],
  sources: [
    src(
      'W1',
      'Product page: "Advanced event logging, auditing, and exporting for IT admins"; filtering; pricing lines',
      'https://workos.com/audit-logs',
    ),
    src(
      'W2',
      'Docs overview: event structure, schemas required before emitting, Dashboard viewing, retention defaults',
      'https://workos.com/docs/audit-logs',
    ),
    src('W3', 'Admin Portal: "Users will be able to view and export Audit Log events…"', 'https://workos.com/docs/audit-logs/admin-portal'),
    src('W4', 'Platform Audit Logs (optional WorkOS-emitted events)', 'https://workos.com/docs/audit-logs/platform-audit-logs'),
    src(
      'W5',
      'Log Streams: Datadog, Splunk, AWS S3, Google Cloud Storage, Microsoft Sentinel, Snowflake, Generic HTTPS',
      'https://workos.com/docs/audit-logs/log-streams',
    ),
    src('W6', 'On-prem deployment guide', 'https://workos.com/docs/on-prem-deployment'),
    src('W7', 'Create schema API', 'https://workos.com/docs/reference/audit-logs/schema'),
    src('W8', 'Metadata schema: optional validation', 'https://workos.com/docs/audit-logs/metadata-schema'),
    src(
      'W9',
      'OpenAPI spec, `AuditLogEventIngestionDto` and `AuditLogEventDto`: required fields and the `occurred_at` default',
      'https://github.com/workos/openapi-spec/blob/main/spec/open-api-spec.yaml',
      ['https://workos.com/docs/reference/audit-logs/event'],
    ),
    src(
      'W10',
      'Exporting events: "must span no more than 31 days, regardless of the retention period"',
      'https://workos.com/docs/audit-logs/exporting-events',
      ['https://workos.com/docs/reference/audit-logs/export'],
    ),
    src('W11', 'Set retention API: `1_MONTH` to `11_MONTHS`, `1_YEAR` to `10_YEARS`', 'https://workos.com/docs/reference/audit-logs/retention', [
      'https://github.com/workos/openapi-spec/blob/main/spec/open-api-spec.yaml',
    ]),
    src('W12', 'Widgets API, audit events (GraphQL)', 'https://workos.com/docs/widgets-api/audit-logs/audit-events.md'),
  ],
  unverified:
    'Which storage engine holds the events, and which data-residency options exist; how the charge per million stored events relates to the 30-day default; event size and rate limits; Admin Portal link expiry and filter options; whether the Widgets GraphQL API is generally available.',
};

const pangea: Comparison = {
  slug: 'pangea',
  path: '/compare/pangea',
  name: 'Pangea Secure Audit Log',
  title: 'Logbird and Pangea Secure Audit Log',
  summary:
    "The Pangea Secure Audit Log documentation describes a hosted service with tamper evidence. Each event goes into a Merkle tree, and the tree's root hashes are published to Arweave, a public ledger. Search results can include a proof for each event, and events can be signed. Logs move through hot, warm and cold storage. A React viewer lets your customers search their logs and check the proofs. Logbird has no tamper evidence.",
  summarySourceIds: [...range('P', 1, 4), 'P9'],
  note: {
    kind: 'status',
    title: `Ownership and availability on ${longDate(ACCESSED)}`,
    body: "CrowdStrike completed its acquisition of Pangea on 26 September 2025. Pangea's Secure Audit Log service page and signup page now redirect to CrowdStrike's Falcon Guardian page, which doesn't mention Secure Audit Log. The Secure Audit Log documentation is still online. We couldn't confirm that new customers can buy the service. Ask CrowdStrike before you choose it.",
    sourceIds: ['P5', 'P6', 'P7'],
  },
  card: 'A hosted audit log with cryptographic proofs for its events. Pangea has been part of CrowdStrike since September 2025, and its signup page redirects there.',
  fit: "You need cryptographic proof that audit events haven't been changed, and CrowdStrike confirms you can buy the service.",
  rows: [
    {
      label: 'Licence and source',
      logbird: 'MIT',
      them: 'Hosted service, no source published; SDKs and the viewer component are MIT',
      sourceIds: ['P8', 'P9'],
    },
    {
      label: 'Self-host',
      logbird: LOGBIRD_SELF_HOST,
      them: "No self-host option documented; Pangea's Edge and Private Cloud models don't list the audit service",
      sourceIds: ['P10', 'P11'],
    },
    { label: 'Hosting model', logbird: LOGBIRD_HOSTING, them: 'Hosted on `pangea.cloud`', sourceIds: ['P12'] },
    {
      label: 'Schema',
      logbird: 'Only an `action` string is required; recommended envelope',
      them: "Templates (for example Timestamp, Actor, Action, Status, Target, Source, Tenant ID, Old, New, Message) or a custom schema per configuration; the schema can't change after creation",
      sourceIds: ['P13'],
    },
    {
      label: 'Tamper evidence',
      logbird: 'None',
      them: 'Merkle-tree tamperproofing, roots published to Arweave, optional event signing',
      sourceIds: ['P2'],
    },
    {
      label: 'Search',
      logbird: 'Query language and guarded SQL `WHERE` mode',
      them: '`field:value` with `AND`, `OR`, parentheses and quotes; up to 10,000 results per search',
      sourceIds: ['P14', 'P12'],
    },
    {
      label: 'Retention',
      logbird: 'Per project, 7 days to 10 years; hourly permanent deletion',
      them: 'Hot up to 14 days, warm up to 10 years, cold up to 10 years (cold retrievable on request)',
      sourceIds: ['P4', 'P15'],
    },
    {
      label: 'Customer-facing viewer',
      logbird: LOGBIRD_VIEWER,
      them: 'Embeddable React component, `@pangeacyber/react-mui-audit-log-viewer`, wired to your backend',
      sourceIds: ['P9'],
    },
    {
      label: 'Pricing',
      logbird: LOGBIRD_PRICING,
      them: 'No public price list found. Signup redirects to CrowdStrike',
      sourceIds: ['P7', 'P16'],
    },
  ],
  chooseThem: [
    "You need **cryptographic proof** that audit events haven't been changed, with verifiable published roots.",
    'You want **event signing** with managed or imported keys.',
    'You want a **ready-made, embeddable viewer** that also verifies integrity.',
    'You want **hot, warm and cold storage** in a hosted service.',
  ],
  chooseLogbird: [
    'Your events must **stay on your own servers**, under an MIT licence.',
    'You want to **start with only an action name** and add fields later.',
    'Your team needs an **operator console** with entity pages, operation trees, workers and retries, and SQL.',
    GITHUB_PUBLIC
      ? 'You want **SQL-level questions** answered against your own ClickHouse, under limits you can read in the code.'
      : 'You want **SQL-level questions** answered against your own ClickHouse, under documented limits.',
  ],
  sources: [
    src(
      'P1',
      'About: "transparent, immutable, and cryptographically verifiable tamperproof audit logging"',
      'https://pangea.cloud/docs/audit/overview/about',
    ),
    src(
      'P2',
      'Tamperproofing: Merkle trees, roots published to Arweave, membership and consistency proofs, signing',
      'https://pangea.cloud/docs/audit/about-tamperproofing',
    ),
    src('P3', 'Secure Audit Log docs home', 'https://pangea.cloud/docs/audit/'),
    src('P4', 'Settings: log signing, retention tiers', 'https://pangea.cloud/docs/audit/getting-started/settings'),
    src(
      'P5',
      'CrowdStrike press release, 16 Sep 2025: agreement to acquire Pangea',
      'https://www.crowdstrike.com/en-us/press-releases/crowdstrike-to-acquire-pangea-to-secure-every-layer-of-enterprise-ai/',
    ),
    src(
      'P6',
      'CrowdStrike FY2026 10-K: acquisition completed 26 Sep 2025',
      'https://www.sec.gov/Archives/edgar/data/1535527/000153552726000010/crwd-20260131.htm',
    ),
    src(
      'P7',
      '`pangea.cloud/services/secure-audit-log/` and `/signup/` redirect to this CrowdStrike Falcon Guardian page (checked by direct HTTP request; cached copies and search results can show an older address)',
      'https://www.crowdstrike.com/en-us/platform/falcon-guardian-aidr/',
    ),
    src('P8', 'SDK repositories (licence field: MIT)', 'https://github.com/pangeacyber'),
    src('P9', 'React viewer docs and package', 'https://pangea.cloud/docs/libraries/react-mui-audit-log-viewer/', [
      'https://github.com/pangeacyber/pangea-javascript/tree/main/packages/react-mui-audit-log-viewer',
    ]),
    src('P10', 'Deployment models', 'https://pangea.cloud/docs/deployment-models/', ['https://pangea.cloud/docs/deployment-models/edge']),
    src('P11', 'Private Cloud', 'https://pangea.cloud/docs/deployment-models/private-cloud'),
    src('P12', 'API reference: base URL, `/v2/log` (1–1000 events), search limits', 'https://pangea.cloud/docs/api/audit/'),
    src('P13', 'Configuration and schemas', 'https://pangea.cloud/docs/audit/getting-started/configuration'),
    src('P14', 'Searching the logs', 'https://pangea.cloud/docs/audit/using-secure-audit-log/searching-the-logs'),
    src('P15', 'Cold export: archived logs, retrieved on request', 'https://pangea.cloud/docs/audit/using-secure-audit-log/cold-export'),
    src(
      'P16',
      'Billing page: renders no price list ("Loading billing information…")',
      'https://pangea.cloud/docs/admin-guide/organizations/billing/',
    ),
  ],
  unverified:
    'Whether CrowdStrike sells Secure Audit Log to new customers, and at what price; which storage engine holds the events; the signing algorithm; whether `message` is required in the default template.',
};

// PgStack was called Bemi until December 2026. The slug and path keep the old name so existing links work.
const bemi: Comparison = {
  slug: 'bemi',
  path: '/compare/bemi',
  name: 'PgStack Audit',
  title: 'Logbird and PgStack Audit (formerly Bemi)',
  summary:
    'PgStack Audit records changes to rows in Postgres tables. It reads the write-ahead log, so it captures inserts, updates and deletes made by your application, by scripts and by SQL clients. You choose which tables to track. Optional ORM integrations add context such as the user or the API endpoint. Logbird records the actions your code sends, including actions that never touch your database.',
  summarySourceIds: ['B1', 'B4'],
  note: {
    kind: 'category',
    title: 'Bemi is now PgStack',
    body: "PgStack announced the new name on 17 December 2026, and bemi.io redirects to pgstack.io. Bemi's core repository is archived and no longer maintained. PgStack has two products: Audit records row changes, and Access gives people temporary, recorded database access. This page covers Audit.",
    sourceIds: ['B2', 'B3', 'B8'],
  },
  card: 'Formerly Bemi. Records row changes in Postgres tables by reading the write-ahead log.',
  fit: 'You want inserts, updates and deletes in your Postgres tables recorded without adding code for each one.',
  rows: [
    {
      label: 'What it records',
      logbird: 'Actions your code sends',
      them: 'Inserts, updates and deletes in the Postgres tables you track',
      sourceIds: ['B1', 'B4'],
    },
    {
      label: 'How it captures',
      logbird: 'SDK or HTTP calls you add. An action you do not send is not recorded',
      them: 'Postgres logical replication, including changes made with SQL outside your application',
      sourceIds: ['B1', 'B5'],
    },
    {
      label: 'Reads and refused attempts',
      logbird: 'Recorded when your code sends an event for them',
      them: 'Audit does not record `SELECT` queries. PgStack Access records the SQL run through its own sessions',
      sourceIds: ['B4'],
    },
    { label: 'Databases', logbird: "Any. Logbird doesn't read your database", them: 'PostgreSQL', sourceIds: ['B1', 'B5'] },
    {
      label: 'Licence',
      logbird: 'MIT',
      them: 'ORM integrations: LGPL-3.0. Archived Bemi core: SSPL-1.0',
      sourceIds: ['B8', 'B9'],
    },
    {
      label: 'Self-host',
      logbird: LOGBIRD_SELF_HOST,
      them: 'The docs ask you to contact PgStack to discuss it',
      sourceIds: ['B7'],
    },
    { label: 'Hosted offering', logbird: LOGBIRD_HOSTED_OFFERING, them: 'Hosted by PgStack', sourceIds: ['B7'] },
    {
      label: 'Data model',
      logbird: 'Recommended envelope: actor, executor, tenant, targets, changes, operation',
      them: '`changes` table: database, schema, table, primary key, operation, before, after, context',
      sourceIds: ['B6'],
    },
    {
      label: 'Query',
      logbird: 'Query language and guarded SQL `WHERE` mode in a console',
      them: 'SQL on the `changes` table, or ORM integrations such as Prisma and Rails',
      sourceIds: ['B6', 'B10', 'B11'],
    },
    {
      label: 'Retention',
      logbird: 'Per project, 7 days to 10 years; hourly permanent deletion; self-host included',
      them: '30 days, 90 days or unlimited. The free plan keeps 30 days',
      sourceIds: ['B12'],
    },
    {
      label: 'Storage',
      logbird: LOGBIRD_STORAGE,
      them: 'A separate PostgreSQL-compatible database that PgStack runs',
      sourceIds: ['B4', 'B7'],
    },
    {
      label: 'Pricing',
      logbird: LOGBIRD_PRICING,
      them: `Free for 1,000 row changes a month. Prepaid rates listed on ${longDate(ACCESSED)} are $0.10 to $2.24 per 1,000 row changes, by volume and retention. An update to 100 rows counts as 100 changes`,
      sourceIds: ['B12'],
    },
  ],
  chooseThem: [
    'You want **row changes in Postgres captured automatically**, without adding code for each one.',
    'You need **before-and-after values** for changes made by scripts, migrations or SQL clients outside your application.',
    'You want to **query row history with SQL or your ORM**.',
  ],
  chooseLogbird: [
    'You want to record **sign-ins, refused requests, failed payments and exports**, or queue work that changes no table.',
    'Your data is in **more than one store**, or outside Postgres.',
    'You need the **actor, the executor and the impersonator** on each event, with operation trees across requests and jobs.',
    'You want an **MIT-licensed audit log you can host yourself**, with retention controls included.',
  ],
  sources: [
    src('B1', 'PgStack Audit overview: row changes through logical replication, optional ORM context', 'https://pgstack.io/docs/audit'),
    src('B2', 'Announcement, 17 Dec 2026: "Bemi is now PgStack"', 'https://pgstack.io/blog/bemi-is-now-pgstack'),
    src(
      'B3',
      'Docs home: "PgStack (formerly Bemi) includes Access … and Audit". `bemi.io` and `docs.bemi.io` redirect to pgstack.io (checked by HTTP request)',
      'https://pgstack.io/docs',
    ),
    src('B4', 'Audit FAQ: tracked tables, changes outside the application, `SELECT` queries, storage', 'https://pgstack.io/docs/audit/faq'),
    src('B5', 'Upstream PostgreSQL: logical replication settings', 'https://pgstack.io/docs/audit/upstream-postgresql'),
    src('B6', 'Query change history: columns of the `changes` table', 'https://pgstack.io/docs/audit/query-change-history'),
    src('B7', 'Hosting and open source: what PgStack runs, self-hosting by contact', 'https://pgstack.io/docs/self-hosting'),
    src(
      'B8',
      'Archived Bemi repository: "no longer maintained". Licence file: Server Side Public License, version 1',
      'https://github.com/pgstack-io/bemi-io',
      ['https://github.com/pgstack-io/bemi-io/blob/main/LICENSE'],
    ),
    src('B9', 'ORM integration repositories (licence field: LGPL-3.0)', 'https://github.com/pgstack-io/pgstack-prisma', [
      'https://github.com/pgstack-io/pgstack-rails',
      'https://github.com/pgstack-io',
    ]),
    src('B10', 'Prisma integration', 'https://pgstack.io/docs/audit/orms/prisma'),
    src('B11', 'Rails integration', 'https://pgstack.io/docs/audit/orms/rails'),
    src('B12', 'Pricing: free plan, prepaid rates, retention choices, what counts as a row change', 'https://pgstack.io/pricing'),
  ],
  unverified:
    'The terms and price of running PgStack yourself; whether it has a ready-made viewer for your customers; which PostgreSQL versions it supports; whether tamper evidence is available.',
};

/** In the order of marketing/copy/compare/README.md. */
export const comparisons: Comparison[] = [retraced, workos, pangea, bemi];

export function getComparison(slug: Comparison['slug']): Comparison {
  const comparison = comparisons.find((entry) => entry.slug === slug);
  if (!comparison) {
    throw new Error(`Unknown comparison: ${slug}`);
  }
  return comparison;
}

/** `2026-11-07` → `7 November 2026`, without Intl so server and client always agree. */
export function longDate(iso: string): string {
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const [year, month, day] = iso.split('-').map(Number);
  return `${day} ${months[(month ?? 1) - 1]} ${year}`;
}
