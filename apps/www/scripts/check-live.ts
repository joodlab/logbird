import { siteDecision } from '../../app/server/site-paths';
import { siteConfigFrom } from '../src/env';
import { inlineScripts, scriptHash, scriptSources } from '../src/lib/csp';
import { OBFUSCATED_EMAIL } from '../src/lib/email-off';
import { bodyText, collectAssetUrls, compareAssets, manifestIconUrls, mediaType, reasonText } from '../src/lib/live-assets';
import { securityHeaders } from '../src/lib/security-headers';
import { prerenderPaths } from '../src/lib/site-map';
import { loadPublicEnv } from './public-env';

/**
 * Checks a running site the way a browser sees it: every page and a set of unknown, dotted, escaped and API paths.
 * Each HTML response must carry one Content-Security-Policy without 'unsafe-inline' whose script hashes cover every
 * inline script in that very body, plus the other security headers; unknown paths must be the 404 page with status
 * 404, except the one documented redirect (Cloudflare's asset router decodes `%2F` and redirects
 * `/x%2f..%2fabout%2findex.html` to `/about/`, where the Node server answers 404; either is a static page with its own
 * policy); unknown /site-api/* paths must answer JSON. Use it against `pnpm start`, `pnpm serve:static`, `wrangler dev` and a
 * deploy, so a target that renders pages on demand (fresh, unhashed inline scripts) fails here, not in a browser.
 *
 * POST to a page path must be a 405 on every target.
 *
 * No page may carry Cloudflare's email obfuscation (`/cdn-cgi/l/email-protection`, `__cf_email__`): run this against
 * the deploy to prove the `email_off` wrap (src/lib/email-off.ts) holds at the edge.
 *
 *   BASE_URL=http://127.0.0.1:4620 [NO_API=1] tsx scripts/check-live.ts
 *
 * NO_API=1 skips the API checks (serve-static has no /site-api).
 *
 * SHARED_ORIGIN=1 checks a console that forwards the site (LOGBIRD_SITE_URL, docs/coolify.md), e.g. production:
 * only the paths the console routes to the site get the site checks (apps/app/server/site-paths.ts decides), and
 * console-owned paths (sign-in, API, unknown paths) must answer from the console, never with a site page.
 *
 *   SHARED_ORIGIN=1 BASE_URL=https://<console origin> tsx scripts/check-live.ts
 *
 * Files served stale: every /media/, /og/, /brand/ and web-manifest URL a page references (and the manifest's icons)
 * is fetched twice, as written and with a random extra query that no cache has seen, and the bytes must be identical.
 * A difference means a cache (the CDN or a browser) is serving an old file under a URL whose page now describes a new
 * one; the run fails and lists the files. An unversioned URL to such a file, or a capture page that references no
 * /media/ file, fails too. Run it after each deploy.
 */
const base = process.env.BASE_URL ?? 'http://127.0.0.1:4620';
const shared = process.env.SHARED_ORIGIN === '1';
const routedToSite = (path: string) => !shared || siteDecision({ pathname: path, method: 'GET', cookie: '' }) === 'site';
const allUnknown = [
  '/no-such-page',
  '/product/no-such-page',
  '/compare/bemi/no-such-page',
  '/foo.bar',
  '/x.js',
  '/blog/no-such-post.md',
  '/site-assets/missing.js',
  '/x%2f..%2fabout%2findex.html',
  '/site-api',
  '/_headers',
  // Case variants of real files and pages: hosts with case-insensitive file systems must not serve or render them.
  '/ROBOTS.TXT',
  '/Sitemap.xml',
  '/Brand/logbird-favicon.svg',
  '/About/index.html',
  '/ABOUT',
];
/**
 * The only unknown path allowed to redirect, and where to: Cloudflare's asset router decodes `%2F` and sends this one to
 * the static About page (with its own policy). Every other unknown path must stay a 404, so a host that redirects
 * missing pages to a real page fails.
 */
const DOCUMENTED_REDIRECTS: Record<string, string> = { '/x%2f..%2fabout%2findex.html': '/about' };
const unknown = allUnknown.filter(routedToSite);
/** Paths the console keeps: on a shared origin none of them may answer with a site page. */
const consoleOwned = shared ? ['/login', '/no-such-page', '/ABOUT', '/site-api', '/x%2f..%2fabout%2findex.html'] : [];
/** An inline script only the site's pages carry (its theme bootstrap). */
const SITE_MARKER = 'logbird.site.theme';
const api = process.env.NO_API === '1' ? [] : ['/site-api/no-such-endpoint', '/site-api/waitlist/x'];
const problems: string[] = [];
const rows: Record<string, string | number>[] = [];
/** Fixed-name files the pages reference (src/lib/live-assets.ts), as the exact absolute URLs visitors request. */
const assetUrls = new Set<string>();
/** Pages that show console captures: each must reference at least one /media/ file, so a lost image fails the run. */
const MEDIA_PAGES = ['/', '/product', '/use-cases/compliance-evidence', '/use-cases/customer-audit-logs', '/use-cases/support-investigations'];

/** The origin the built pages name in absolute URLs (canonical, cards, JSON-LD): the build's WEB_SITE_URL. */
const publicOrigin = siteConfigFrom(loadPublicEnv()).SITE_URL;
const origins = new Set([new URL(base).origin, new URL(publicOrigin).origin]);
function addAsset(url: string) {
  // The collector reports out-of-origin references. Only request files from the two configured origins.
  if (origins.has(new URL(url).origin)) assetUrls.add(url);
}

function collectAssets(path: string, pageUrl: string, body: string, capturePage: boolean) {
  const { urls: found, problems: collected } = collectAssetUrls(body, pageUrl, [base, publicOrigin]);
  for (const url of found) addAsset(url);
  const fail = (problem: string) => problems.push(`${path}: ${problem}`);
  for (const { path: asset, problem } of collected) fail(`${asset}: ${problem}`);
  const paths = [...found].map((url) => new URL(url).pathname);
  if (capturePage && MEDIA_PAGES.includes(path) && !paths.some((p) => p.startsWith('/media/'))) fail('references no /media/ file');
  if (!paths.includes('/brand/logbird-favicon.svg')) fail('references no favicon');
  if (!paths.includes('/site.webmanifest')) fail('references no web manifest');
}

async function checkHtml(path: string, expected: number) {
  let expectedStatus = expected;
  const response = await fetch(new URL(path, base), { redirect: 'follow' });
  const body = await response.text();
  const policy = response.headers.get('content-security-policy') ?? undefined;
  const sources = scriptSources(policy);
  const scripts = inlineScripts(body);
  const missing = sources ? scripts.filter((script) => !sources.includes(`'${scriptHash(script)}'`)).length : scripts.length;
  const fail = (problem: string) => problems.push(`${path}: ${problem}`);
  const landed = new URL(response.url).pathname.replace(/\/$/, '') || '/';
  if (expectedStatus === 404 && response.redirected) {
    if (DOCUMENTED_REDIRECTS[path] === landed) {
      expectedStatus = 200;
    } else {
      fail(`redirected to ${response.url.replace(base, '')}; only ${Object.keys(DOCUMENTED_REDIRECTS).join(', ')} may redirect`);
    }
  }
  if (response.status !== expectedStatus) {
    fail(`status ${response.status}, expected ${expectedStatus}`);
  }
  if (response.status >= 400 && /\bimmutable\b/i.test(response.headers.get('cache-control') ?? '')) {
    fail('error response inherits immutable asset caching');
  }
  if (mediaType(response.headers.get('content-type')) !== 'text/html') {
    fail(`content-type ${response.headers.get('content-type')}`);
  }
  if (!sources) {
    fail(`no single script-src policy (${policy ?? 'none'})`);
  } else if (sources.includes("'unsafe-inline'")) {
    fail("script-src allows 'unsafe-inline'");
  }
  if (missing) {
    fail(`${missing} of ${scripts.length} inline scripts not covered by the policy`);
  }
  if (OBFUSCATED_EMAIL.test(body)) {
    fail('email addresses rewritten by the CDN (Email Address Obfuscation); see src/lib/email-off.ts');
  }
  if (expectedStatus === 404 && !body.includes('No event at this address.')) {
    fail('not the 404 page');
  }
  for (const [name, value] of Object.entries(securityHeaders)) {
    if (name !== 'Content-Security-Policy' && response.headers.get(name) !== value) {
      fail(`${name}: ${response.headers.get(name) ?? 'missing'}`);
    }
  }
  rows.push({ path, status: response.status, inline: scripts.length, uncovered: missing, url: response.url.replace(base, '') });
  // Every site page is checked, 404 pages too (they share the layout: favicon, manifest), against its own final URL.
  collectAssets(path, response.url, body, expectedStatus === 200);
}

async function checkEach(paths: string[], check: (path: string) => Promise<void>) {
  for (const path of paths) {
    try {
      await check(path);
    } catch (error) {
      problems.push(`${path}: check failed: ${reasonText(error)}`);
      rows.push({ path, status: 'failed', inline: '-', uncovered: '-', url: '-' });
    }
  }
}

await checkEach(prerenderPaths, (path) => checkHtml(path, 200));
await checkEach(unknown, (path) => checkHtml(path, 404));
await checkEach(api, async (path) => {
  const response = await fetch(new URL(path, base));
  const type = response.headers.get('content-type') ?? '';
  if (response.status !== 404 || mediaType(type) !== 'application/json') {
    problems.push(`${path}: API answered ${response.status} ${type}, expected a JSON 404`);
  }
  rows.push({ path, status: response.status, inline: '-', uncovered: '-', url: type });
});
// Pages are static on every target: another method than GET/HEAD outside /site-api/ is a 405 and never a rendered page.
// Node and serve-static answer it themselves (with Allow: GET, HEAD); Cloudflare's asset router answers 405 with an
// empty body before the Worker (server/method-guard.ts is the Worker's own guard if that ever changes).
await checkEach(['/about/', '/no-such-page'].filter(routedToSite), async (path) => {
  const response = await fetch(new URL(path, base), { method: 'POST', redirect: 'manual' });
  const body = await response.text();
  if (response.status !== 405 || /<script|<html/i.test(body)) {
    problems.push(`POST ${path}: ${response.status} with ${body.length} bytes, expected an empty 405`);
  }
  rows.push({
    path: `POST ${path}`,
    status: response.status,
    inline: '-',
    uncovered: '-',
    url: `allow: ${response.headers.get('allow') ?? '-'}, ${body.length} bytes`,
  });
});
await checkEach(consoleOwned, async (path) => {
  const response = await fetch(new URL(path, base), { redirect: 'manual' });
  const body = await response.text();
  if (body.includes(SITE_MARKER) || body.includes('No event at this address.')) {
    problems.push(`${path}: answered with a site page on a shared origin; the console must keep this path`);
  }
  if (response.status >= 500) {
    problems.push(`${path}: the console answered ${response.status}`);
  }
  rows.push({ path: `console ${path}`, status: response.status, inline: '-', uncovered: '-', url: response.headers.get('content-type') ?? '-' });
});
// The manifest's own icons are fixed-name files too. They are read from the very bodies compared (as written and
// uncached), never from a separate request that could answer differently; a manifest with no 200 body has already
// failed the comparison.
const manifests = [...assetUrls].filter((url) => new URL(url).pathname === '/site.webmanifest');
const manifestBodies = new Map<string, Buffer[]>();
const assetProblems = await compareAssets(manifests, fetch, manifestBodies);
const manifestProblems = new Set<string>();
for (const manifest of manifests) {
  for (const body of manifestBodies.get(manifest) ?? []) {
    const icons = manifestIconUrls(bodyText(body), manifest, [base, publicOrigin]);
    for (const icon of icons.urls) addAsset(icon);
    for (const { path, problem } of icons.problems) manifestProblems.add(`${path}: ${problem}`);
  }
}
// Appended one by one: spreading a long list into push() could exceed the argument limit and lose the report.
for (const problem of manifestProblems) problems.push(problem);
for (const problem of await compareAssets([...assetUrls].filter((url) => !manifests.includes(url)))) assetProblems.push(problem);
for (const { path, problem } of assetProblems) problems.push(`${path}: ${problem}`);
const assetProblemCount = assetProblems.length + manifestProblems.size;
rows.push({
  path: `assets ${assetUrls.size} URLs`,
  status: assetProblemCount ? 'problems' : 'same',
  inline: '-',
  uncovered: assetProblemCount,
  url: 'as written vs uncached',
});
console.table(rows);
if (problems.length) {
  console.error(`check-live: ${problems.length} problems at ${base}:\n${problems.join('\n')}`);
  process.exitCode = 1;
} else {
  console.log(`check-live: ${rows.length} responses at ${base}; every HTML response's policy covers its own inline scripts.`);
}
