import { ASSET_VERSIONS } from './asset-versions';
import { elements, parsePage } from './page-dom';

/**
 * The fixed-name files a page references (/media/, /og/, /brand/, the web manifest), for check-live.ts: read from the
 * parsed HTML (any attribute quoting), every srcset entry, social-card meta tags and JSON-LD image references. Each is
 * kept as the exact absolute URL a visitor's browser requests, origin included, so the check fetches what visitors get.
 */
const ASSET = /^\/(?:media|og|brand)\/|^\/site\.webmanifest$/;

/** A reference that names a fixed-name file kind; it must resolve to the site's own directory for that kind. */
const ASSET_LIKE = /\/(?:media|og|brand)\/|site\.webmanifest/;

/**
 * A rejection reason as text: a fetch or a body stream can reject with anything, `null` included, even a value that
 * cannot be converted to a string; this never throws.
 */
export function reasonText(reason: unknown): string {
  try {
    return reason instanceof Error ? String(reason.message) : String(reason);
  } catch {
    return 'a reason that cannot be shown as text';
  }
}

/** Media types are case-insensitive and may include parameters. */
export const mediaType = (value: string | null) => value?.split(';', 1)[0]?.trim().toLowerCase() ?? '';

/** A body as text the way `Response.text()` decodes it: UTF-8, a byte order mark dropped. */
export const bodyText = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

interface AssetProblem {
  path: string;
  problem: string;
}

/**
 * The first base href resolves against the page's final URL and governs relative references. `allowedOrigins`
 * are the checked origin and the public one: a page or manifest that redirected elsewhere does not widen them, so an
 * asset that resolves to another host fails.
 */
export function collectAssetUrls(html: string, pageUrl: string, allowedOrigins: string[] = [pageUrl]) {
  const urls = new Set<string>();
  const problems: AssetProblem[] = [];
  const origins = new Set(allowedOrigins.map((origin) => new URL(origin).origin));
  const nodes = [...elements(parsePage(html))];
  const base = nodes.find(({ tag, attrs }) => tag === 'base' && attrs.href !== undefined);
  const resolved = URL.parse(base?.attrs.href ?? '', pageUrl);
  const documentUrl = resolved && !['data:', 'javascript:'].includes(resolved.protocol) ? resolved.href : pageUrl;
  const add = (raw: string) => {
    const value = raw.trim();
    if (!value) return;
    const url = URL.parse(value, documentUrl);
    if (!url) {
      if (ASSET_LIKE.test(value)) problems.push({ path: pageUrl, problem: `an asset reference is not a URL (${value})` });
      return;
    }
    if (!ASSET.test(url.pathname)) {
      if (ASSET_LIKE.test(url.pathname)) problems.push({ path: url.href, problem: `resolves outside the site's asset directories (${value})` });
      return;
    }
    if (!origins.has(url.origin)) problems.push({ path: url.href, problem: `on ${url.origin}, not the site's origin` });
    urls.add(url.href);
  };
  for (const element of nodes) {
    if (element.tag === 'base') continue;
    const { attrs } = element;
    for (const name of ['src', 'poster', 'href', 'content']) {
      if (attrs[name]) add(attrs[name]);
    }
    for (const name of ['srcset', 'imagesrcset']) {
      for (const entry of (attrs[name] ?? '').split(',')) add(entry.trim().split(/\s+/)[0] ?? '');
    }
  }
  // JSON-LD bodies (the parser keeps no script children): every string in the decoded JSON that names an asset.
  for (const [, attributes = '', body = ''] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (!/\btype\s*=\s*["']?\s*application\/ld\+json\s*["']?/i.test(attributes)) continue;
    const walk = (node: unknown): void => {
      if (typeof node === 'string') add(node);
      else if (Array.isArray(node)) node.forEach(walk);
      else if (node && typeof node === 'object') Object.values(node).forEach(walk);
    };
    try {
      walk(JSON.parse(body));
    } catch {
      problems.push({ path: pageUrl, problem: 'a JSON-LD block does not parse' });
    }
  }
  return { urls, problems };
}

/**
 * The icon URLs a web app manifest names, as absolute URLs resolved against the manifest's URL; an icon on another host,
 * a manifest that does not parse or is not an object with an `icons` list, and an icon without a usable `src` are
 * problems.
 */
export function manifestIconUrls(manifest: string, manifestUrl: string, allowedOrigins: string[] = [manifestUrl]) {
  const origins = new Set(allowedOrigins.map((origin) => new URL(origin).origin));
  const urls: string[] = [];
  const problems: AssetProblem[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest);
  } catch {
    return { urls, problems: [{ path: manifestUrl, problem: 'the web manifest does not parse' }] };
  }
  const icons = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as { icons?: unknown }).icons : undefined;
  if (!Array.isArray(icons)) return { urls, problems: [{ path: manifestUrl, problem: 'the web manifest has no icons list' }] };
  for (const icon of icons) {
    const src = icon && typeof icon === 'object' ? (icon as { src?: unknown }).src : undefined;
    // A blank src resolves to the manifest itself, which says nothing about the icon.
    const url = typeof src === 'string' && src.trim() ? URL.parse(src, manifestUrl) : null;
    if (!url) {
      problems.push({ path: manifestUrl, problem: `a manifest icon has no usable src (${JSON.stringify(src) ?? 'none'})` });
      continue;
    }
    if (!origins.has(url.origin)) problems.push({ path: url.href, problem: `manifest icon on ${url.origin}, not the site's origin` });
    const types = fileTypes(url.pathname);
    if (!types?.some((type) => type.startsWith('image/')) || (typeof icon.type === 'string' && !types.includes(mediaType(icon.type)))) {
      problems.push({ path: url.href, problem: 'manifest icon must be an image' });
      continue;
    }
    urls.push(url.href);
  }
  return { urls, problems };
}

/** The content type each kind of file must be served with; a fallback HTML page under an image URL fails. */
const TYPES = new Map([
  ['avif', ['image/avif']],
  ['webp', ['image/webp']],
  ['png', ['image/png']],
  ['svg', ['image/svg+xml']],
  ['webm', ['video/webm']],
  ['webmanifest', ['application/json', 'application/manifest+json']],
]);
const fileTypes = (path: string) => TYPES.get(path.slice(path.lastIndexOf('.') + 1));

/** Inverse of screenshotUrl and clipUrls. All widths and encodings share their source capture's version. */
function mediaKey(pathname: string) {
  return pathname
    .slice('/media/'.length)
    .replace(/-(light|dark)-\d+\.(avif|webp)$/, '/$1')
    .replace(/-poster\.webp$/, '-poster');
}

/**
 * Fetches each exact URL as written and with a random extra query no cache has seen. Different bytes mean a cache is
 * serving an old file under a URL whose page now describes a new one. Redirects are not followed: a fixed-name file must
 * answer itself, since a redirect could drop both queries and compare two cached copies. An unversioned URL, a file
 * with the wrong content type (such as an HTML fallback under an image URL) and a failed fetch are reported too.
 * `bodies` receives every successful body in request order, even when the other request fails.
 */
export async function compareAssets(urls: Iterable<string>, fetcher: typeof fetch = fetch, bodies?: Map<string, Buffer[]>) {
  const problems: AssetProblem[] = [];
  const fetchOnce = async (url: string) => {
    const response = await fetcher(url, { redirect: 'manual' });
    const bytes = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      location: response.headers.get('location'),
      type: mediaType(response.headers.get('content-type')),
      bytes,
    };
  };
  for (const url of [...urls].sort()) {
    try {
      const parsed = new URL(url);
      const version = parsed.searchParams.get('v') ?? '';
      const expected = fileTypes(parsed.pathname);
      if (!expected) problems.push({ path: url, problem: 'not a known media, card, brand or manifest file type' });
      if (!/^[0-9a-f]{8,}$/.test(version) || parsed.searchParams.getAll('v').length !== 1) {
        problems.push({ path: url, problem: 'unversioned URL to a fixed-name file' });
      } else if (expected && parsed.pathname.startsWith('/media/')) {
        const committed = ASSET_VERSIONS[mediaKey(parsed.pathname)];
        if (version !== committed) problems.push({ path: url, problem: committed ? `expected media version ${committed}` : 'unknown media source' });
      }
      const uncached = new URL(url);
      uncached.searchParams.set('cb', crypto.randomUUID());
      const [plainResult, freshResult] = await Promise.allSettled([fetchOnce(url), fetchOnce(uncached.href)]);
      const results = [
        ['as written', plainResult],
        ['uncached', freshResult],
      ] as const;
      const failures = new Set<string>();
      for (const [label, result] of results) {
        if (result.status === 'rejected') {
          failures.add(reasonText(result.reason));
          continue;
        }
        const response = result.value;
        if (bodies && response.status === 200) bodies.set(url, [...(bodies.get(url) ?? []), response.bytes]);
        if (response.status >= 300 && response.status < 400) {
          problems.push({ path: url, problem: `redirects (${response.status} to ${response.location ?? 'nowhere'}, ${label})` });
        }
      }
      for (const failure of failures) problems.push({ path: url, problem: `fetch failed: ${failure}` });
      for (const [label, result] of results) {
        if (result.status === 'fulfilled' && expected && !expected.includes(result.value.type)) {
          problems.push({ path: url, problem: `served as ${result.value.type || 'no content type'} (${label})` });
        }
      }
      if (plainResult.status === 'rejected' || freshResult.status === 'rejected') continue;
      const plain = plainResult.value;
      const fresh = freshResult.value;
      if (plain.status !== 200 || fresh.status !== 200) {
        problems.push({ path: url, problem: `answered ${plain.status} as written and ${fresh.status} uncached` });
      } else if (!plain.bytes.equals(fresh.bytes)) {
        problems.push({ path: url, problem: `stale: ${plain.bytes.length} bytes as written vs ${fresh.bytes.length} bytes uncached` });
      }
    } catch (error) {
      problems.push({ path: url, problem: `fetch failed: ${reasonText(error)}` });
    }
  }
  return problems;
}
