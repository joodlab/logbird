import { demo } from '../content/demo';
import { homeMeta } from '../content/home';
import { pricing } from '../content/pricing';
import { complianceEvidence } from '../content/use-cases/compliance-evidence';
import { customerAuditLogs } from '../content/use-cases/customer-audit-logs';
import { supportInvestigations } from '../content/use-cases/support-investigations';
import { GITHUB_PUBLIC } from '../env';
import { CLOUD_OPEN } from './cloud';
import { buildLog, postPath, posts, releases } from './publications';

export interface SitePage {
  path: string;
  title: string;
  description: string;
  section: 'product' | 'developers' | 'company' | 'legal' | 'compare' | 'resources';
  priority: number;
  changefreq: 'daily' | 'weekly' | 'monthly' | 'yearly';
  ogSlug: string;
  /** The social card's words, when the title and description don't suit it (`ogWords`). The page's metadata keeps those. */
  ogTitle?: string;
  ogDescription?: string;
  inNav?: boolean;
  inFooter?: boolean;
  /** Shorter label for the footer, when the title is long. */
  footerTitle?: string;
  /** The whole <title>, when the page sets its own instead of "<title> · Logbird". */
  fullTitle?: string;
  /**
   * Designed and approved for publishing. Pages that aren't ready render a placeholder, are `noindex`, and are left out
   * of the nav, footer, sitemap and llms.txt. Each page PR flips its own flag.
   */
  ready: boolean;
}
export const siteMap: SitePage[] = [
  {
    path: '/',
    ...homeMeta,
    section: 'product',
    priority: 1,
    changefreq: 'daily',
    ready: true,
    ogSlug: 'home',
    inNav: false,
    inFooter: false,
  },
  {
    path: '/product',
    title: 'Product',
    description:
      "Search every event, follow actors, tenants, workers and records, and open operation trees. An hourly worker deletes events older than your project's retention window.",
    section: 'product',
    priority: 0.9,
    changefreq: 'weekly',
    ready: true,
    ogSlug: 'product',
    inNav: true,
    inFooter: true,
    footerTitle: 'Product tour',
  },
  {
    path: '/product/demo',
    ...demo.meta,
    section: 'product',
    priority: 0.9,
    changefreq: 'monthly',
    ready: true,
    ogSlug: 'demo',
    inNav: true,
    inFooter: true,
  },
  {
    path: '/developers',
    title: 'Developers',
    description:
      'Send audit events from TypeScript, Hono, TanStack Start, Nuxt or any HTTP client, and show history with the Vue helpers. Envelope guide, workers, delivery semantics and limits.',
    section: 'developers',
    priority: 0.9,
    changefreq: 'weekly',
    ready: true,
    ogSlug: 'developers',
    ogTitle: 'Developer guide',
    ogDescription: 'Send audit events with TypeScript, .NET or HTTP, and read them back through the API.',
    inNav: true,
    inFooter: true,
    footerTitle: 'Developer guide',
  },
  {
    path: '/self-hosting',
    title: 'Self-host',
    description: 'Run Logbird on your own server with Docker Compose or Coolify. Bring your own Postgres, ClickHouse and Redis, add TLS, back it up.',
    section: 'developers',
    priority: 0.9,
    changefreq: 'weekly',
    ready: true,
    ogSlug: 'self-hosting',
    inNav: true,
    inFooter: true,
  },
  {
    path: '/cloud',
    title: 'Cloud',
    description: CLOUD_OPEN
      ? `Logbird Cloud runs the same ${GITHUB_PUBLIC ? 'open-source ' : ''}codebase for you. Early access for invited teams: request access or sign in. ${pricing.cloud.metaNote}`
      : `Logbird Cloud will run the same ${GITHUB_PUBLIC ? 'open-source ' : ''}codebase for you. It isn't open yet. Join the waitlist. ${pricing.cloud.metaNote}`,
    section: 'product',
    priority: 0.9,
    changefreq: 'weekly',
    ready: true,
    ogSlug: 'cloud',
    inNav: true,
    inFooter: true,
  },
  {
    path: '/pricing',
    ...pricing.meta,
    section: 'product',
    priority: 0.8,
    changefreq: 'weekly',
    ready: true,
    ogSlug: 'pricing',
    inNav: true,
    inFooter: true,
  },
  {
    path: '/use-cases/compliance-evidence',
    ...complianceEvidence.meta,
    section: 'product',
    priority: 0.7,
    changefreq: 'monthly',
    ready: true,
    ogSlug: 'use-case-compliance-evidence',
    inNav: false,
    inFooter: true,
  },
  {
    path: '/use-cases/customer-audit-logs',
    ...customerAuditLogs.meta,
    section: 'product',
    priority: 0.7,
    changefreq: 'monthly',
    ready: true,
    ogSlug: 'use-case-customer-audit-logs',
    ogDescription: 'Show each customer account its own history inside your product. Authorize every read and render it with your components.',
    inNav: false,
    inFooter: true,
  },
  {
    path: '/use-cases/support-investigations',
    ...supportInvestigations.meta,
    section: 'product',
    priority: 0.7,
    changefreq: 'monthly',
    ready: true,
    ogSlug: 'use-case-support-investigations',
    inNav: false,
    inFooter: true,
  },
  {
    path: '/open-source',
    title: 'Open source',
    description: `The Logbird product is MIT-licensed: API, console, worker, SDK and integrations, in one repository${GITHUB_PUBLIC ? ' on GitHub' : ' that opens publicly soon'}.`,
    section: 'developers',
    priority: 0.8,
    changefreq: 'monthly',
    ready: true,
    ogSlug: 'open-source',
    inNav: true,
    inFooter: true,
  },
  {
    path: '/security',
    title: 'Security',
    description:
      "How Logbird isolates projects, stores keys, guards SQL, deletes expired data and records its own management actions, and what we don't claim yet.",
    section: 'company',
    priority: 0.7,
    changefreq: 'monthly',
    ready: true,
    ogSlug: 'security',
    inNav: false,
    inFooter: true,
  },
  {
    path: '/compare',
    title: 'Compare',
    description: 'Logbird compared with Retraced, WorkOS Audit Logs, Pangea Secure Audit Log and PgStack (formerly Bemi), with sources and dates.',
    section: 'compare',
    priority: 0.8,
    changefreq: 'monthly',
    ready: true,
    ogSlug: 'compare',
    ogTitle: 'Compare audit log tools',
    ogDescription: 'How Logbird compares with Retraced, WorkOS, Pangea and PgStack, with dated sources.',
    inNav: false,
    inFooter: true,
    footerTitle: 'All comparisons',
  },
  {
    path: '/compare/retraced',
    title: 'Retraced',
    description: 'Retraced is a self-hosted Apache-2.0 audit log service with a React viewer. Compared with Logbird, with sources and dates.',
    section: 'compare',
    priority: 0.7,
    changefreq: 'monthly',
    ready: true,
    ogSlug: 'compare-retraced',
    ogTitle: 'Logbird and Retraced',
    ogDescription: 'Compare two self-hosted audit logs by search, retention, customer viewer and licence.',
    inNav: false,
    inFooter: true,
  },
  {
    path: '/compare/workos-audit-logs',
    title: 'WorkOS Audit Logs',
    description:
      'WorkOS Audit Logs is a hosted audit log API with an Admin Portal viewer and SIEM log streams. Compared with Logbird, with sources and dates.',
    section: 'compare',
    priority: 0.7,
    changefreq: 'monthly',
    ready: true,
    ogSlug: 'compare-workos-audit-logs',
    ogTitle: 'Logbird and WorkOS Audit Logs',
    ogDescription: 'Compare hosting, event schemas, exports, streaming and prices.',
    inNav: false,
    inFooter: true,
  },
  {
    path: '/compare/pangea',
    title: 'Pangea',
    description:
      'Pangea Secure Audit Log is a hosted audit log with cryptographic proofs, owned by CrowdStrike. Compared with Logbird, with sources and dates.',
    section: 'compare',
    priority: 0.7,
    changefreq: 'monthly',
    ready: true,
    ogSlug: 'compare-pangea',
    ogTitle: 'Logbird and Pangea Secure Audit Log',
    ogDescription: 'Compare tamper evidence, hosting, retention and availability.',
    inNav: false,
    inFooter: true,
  },
  {
    path: '/compare/bemi',
    title: 'PgStack (formerly Bemi)',
    description:
      'PgStack Audit, formerly Bemi, records row changes in Postgres tables. Logbird records the actions your app sends. Compared with sources and dates.',
    section: 'compare',
    priority: 0.7,
    changefreq: 'monthly',
    ready: true,
    ogSlug: 'compare-bemi',
    ogTitle: 'Logbird and PgStack Audit',
    ogDescription: 'Compare application events with Postgres row changes. PgStack was formerly Bemi.',
    inNav: false,
    inFooter: true,
  },
  {
    path: '/changelog',
    title: 'Changelog',
    description: 'What changed in Logbird, release by release, plus the build log of what we shipped each day, with real captures.',
    section: 'resources',
    priority: 0.6,
    changefreq: 'weekly',
    // Ready with the first release or the first approved build-log entry (publications.ts).
    ready: releases.length > 0 || buildLog.length > 0,
    ogSlug: 'changelog',
    inNav: false,
    inFooter: true,
  },
  {
    path: '/blog',
    title: 'Blog',
    description: `Notes on building ${GITHUB_PUBLIC ? 'an open-source' : 'an'} audit log: design decisions, guarantees and limits, written by the people building Logbird.`,
    section: 'resources',
    priority: 0.6,
    changefreq: 'weekly',
    // Ready with the first published post (publications.ts).
    ready: posts.length > 0,
    ogSlug: 'blog',
    inNav: false,
    inFooter: true,
  },
  {
    path: '/blog/$slug',
    title: 'Blog post',
    description: 'A post from the Logbird blog.',
    section: 'resources',
    priority: 0.3,
    changefreq: 'monthly',
    ready: false,
    ogSlug: 'blog-draft',
    inNav: false,
    inFooter: false,
  },
  {
    path: '/about',
    title: 'About',
    description: `Logbird is ${GITHUB_PUBLIC ? 'an open-source' : 'an'} audit log for teams who owe their customers a trail of who did what.`,
    section: 'company',
    priority: 0.6,
    changefreq: 'monthly',
    ready: true,
    ogSlug: 'about',
    inNav: false,
    inFooter: true,
  },
  {
    path: '/contact',
    title: 'Contact',
    description: `${CLOUD_OPEN ? 'Request access to Logbird Cloud' : 'Join the Logbird Cloud waitlist'} or send us a question. We store your email only to contact you about Logbird. No trackers.`,
    section: 'company',
    priority: 0.7,
    changefreq: 'monthly',
    ready: true,
    ogSlug: 'contact',
    inNav: false,
    inFooter: true,
  },
  {
    path: '/legal/privacy',
    title: 'Privacy',
    description: 'What the Logbird website and Logbird Cloud collect, why, who processes it, how long it is kept and how to exercise your rights.',
    section: 'legal',
    priority: 0.3,
    changefreq: 'yearly',
    ready: true,
    ogSlug: 'privacy',
    inNav: false,
    inFooter: true,
  },
  {
    path: '/legal/terms',
    title: 'Terms',
    description:
      'The terms for using the Logbird website and Logbird Cloud during early access. The open-source software stays under the MIT licence.',
    section: 'legal',
    priority: 0.3,
    changefreq: 'yearly',
    ready: true,
    ogSlug: 'terms',
    inNav: false,
    inFooter: true,
  },
  {
    path: '/404',
    title: 'Page not found',
    description: 'The requested page could not be found.',
    section: 'resources',
    priority: 0,
    changefreq: 'yearly',
    ready: false,
    ogSlug: '404',
  },
];
/** What a page's social card says: scripts/og-cards.ts draws it and seo.ts versions the card's URL with it. */
export const ogWords = ({ title, description, ogTitle = title, ogDescription = description }: SitePage) => ({
  title: ogTitle,
  description: ogDescription,
});
export const staticPages = siteMap.filter((page) => !page.path.includes('$') && page.path !== '/404');
/**
 * Pages listed in the sitemap and llms.txt. A function, not a snapshot, so it always reflects each page's current
 * `ready` flag (tests flip the legal pages to simulate launch).
 */
export const publishedPages = () => staticPages.filter((page) => page.ready);
/** Every static page plus each published post. */
export const prerenderPaths = [...staticPages.map((page) => page.path), ...posts.map(postPath)];
/** True for designed pages; use it to skip wrappers whose only content is a link to an unready page. */
export const isReady = (path: string) => siteMap.some((page) => page.path === path && page.ready);
export function getPage(path: string): SitePage {
  const page = siteMap.find((entry) => entry.path === path);
  if (!page) {
    throw new Error(`Missing site manifest entry: ${path}`);
  }
  return page;
}
