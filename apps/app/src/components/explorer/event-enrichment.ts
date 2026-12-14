import type { AuditEvent } from '@logbird/contracts';
import { andQuery, formatTerm } from '@/lib/query-language';

type EventContext = AuditEvent['context'];

/** A drawer row: what it reads, and the query that finds events like it (empty when nothing is filterable). */
export interface EnrichmentLine {
  value: string;
  term: string;
}

const NONE: EnrichmentLine = { value: '', term: '' };

const join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(' ');

/**
 * Generic HTTP stacks name the library, not the app: a native app that keeps its platform's default user agent sends
 * one of these first. They read as "via okhttp 4.12.0", never as if they were the app.
 */
const HTTP_LIBRARIES = new Set([
  'alamofire',
  'apache-httpclient',
  'axios',
  'cfnetwork',
  'curl',
  'dalvik',
  'darwin',
  'dart',
  'go-http-client',
  'java',
  'ktor-client',
  'node',
  'node-fetch',
  'okhttp',
  'python-requests',
  'python-urllib',
  'python-httpx',
  'undici',
  'wget',
]);

/** `Name/Version` at the start of a user agent: the product that made the request. */
const PRODUCT = /^\s*([A-Za-z][\w.+-]{0,63})\/([\w.+-]{1,64})/;

/**
 * What a non-browser user agent says about the software that sent it, for the drawer only (the stored client is not
 * changed). Browsers all lead with `Mozilla/`, and the server already names them, so this applies only when it named
 * no browser: `MyApp/4.2 (iPhone; iOS 17.4)` is the app MyApp 4.2, `okhttp/4.12.0` is an HTTP library.
 */
export function nativeClient(userAgent: string): { name: string; version: string; library: boolean } | null {
  const match = PRODUCT.exec(userAgent);
  if (!match) return null;
  const [, name = '', version = ''] = match;
  if (name.toLowerCase() === 'mozilla') return null;
  return { name, version, library: HTTP_LIBRARIES.has(name.toLowerCase()) };
}

/**
 * The drawer's Client row: browser, OS and device, as stored. An `unknown` device with no browser or OS (a user
 * agent the server could not read) says nothing and is hidden. With no browser, a native app or HTTP library named by the user agent stands in
 * for it. The filter finds events from the same client by its filterable parts (versions are not filterable).
 */
export function clientLine(ctx: Pick<EventContext, 'client' | 'userAgent'>): EnrichmentLine {
  const client = ctx.client;
  const browser = client?.browser?.name?.trim() ?? '';
  const os = client?.os?.name?.trim() ?? '';
  const device = client?.device?.trim() ?? '';
  const native = browser ? null : nativeClient(ctx.userAgent ?? '');
  const lead = browser
    ? join(browser, client?.browser?.version)
    : native
      ? native.library
        ? `via ${join(native.name, native.version)}`
        : `${join(native.name, native.version)} (app)`
      : '';
  // `unknown` means the server could not read the user agent: shown only beside a browser or OS it did read.
  const shownDevice = device === 'unknown' && !browser && !os ? '' : device;
  const value = [lead, join(os, client?.os?.version), shownDevice].filter(Boolean).join(' · ');
  if (!value) return NONE;
  const terms = [
    browser ? formatTerm('client.browser', browser) : '',
    os ? formatTerm('client.os', os) : '',
    shownDevice ? formatTerm('client.device', shownDevice) : '',
  ];
  return { value, term: terms.reduce(andQuery, '') };
}

const regionNames = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }) : null;

export function countryName(code: string): string | null {
  if (!/^[A-Z]{2}$/.test(code)) return null;
  try {
    const name = regionNames?.of(code);
    return name && name !== code ? name : null;
  } catch {
    return null;
  }
}

/**
 * The drawer's Location row, from the widest place to the narrowest: "Germany (DE) · Bavaria · Munich". The code stays
 * beside the country name, since it is what a filter and an export carry. The filter finds events from the same place.
 */
export function locationLine(ctx: Pick<EventContext, 'geo'>): EnrichmentLine {
  const country = ctx.geo?.country?.trim() ?? '';
  const region = ctx.geo?.region?.trim() ?? '';
  const city = ctx.geo?.city?.trim() ?? '';
  const name = country ? countryName(country) : null;
  const value = [name ? `${name} (${country})` : country, region, city].filter(Boolean).join(' · ');
  if (!value) return NONE;
  const terms = [
    country ? formatTerm('geo.country', country) : '',
    region ? formatTerm('geo.region', region) : '',
    city ? formatTerm('geo.city', city) : '',
  ];
  return { value, term: terms.reduce(andQuery, '') };
}

/**
 * The attribute paths a sender's own `context.client` and `context.geo` are also stored under, with the value the
 * Client and Location rows already show for each.
 */
function shownEnrichment(ctx: Pick<EventContext, 'client' | 'geo'>): Map<string, string> {
  const shown = new Map<string, string | undefined>([
    ['context.client.browser.name', ctx.client?.browser?.name],
    ['context.client.browser.version', ctx.client?.browser?.version],
    ['context.client.os.name', ctx.client?.os?.name],
    ['context.client.os.version', ctx.client?.os?.version],
    ['context.client.device', ctx.client?.device],
    ['context.geo.country', ctx.geo?.country],
    ['context.geo.region', ctx.geo?.region],
    ['context.geo.city', ctx.geo?.city],
  ]);
  return new Map([...shown].filter((entry): entry is [string, string] => Boolean(entry[1])));
}

/**
 * The attributes the drawer lists. A client or location the sender sent is also kept as `context.client.*` and
 * `context.geo.*` attributes; where such an attribute holds exactly what the Client or Location row shows, it is left
 * out so the drawer does not say it twice. Anything else stays: a producer extension (`context.client.channel`), a value
 * the server could not accept (a lower-case country code), or the same path in another letter case.
 */
export function listedAttributes(
  attributes: Record<string, string>,
  ctx: Pick<EventContext, 'client' | 'geo'>,
): { entries: [string, string][]; hidden: number } {
  const shown = shownEnrichment(ctx);
  const entries: [string, string][] = [];
  let hidden = 0;
  for (const [key, value] of Object.entries(attributes)) {
    if (shown.get(key) === value) hidden++;
    else entries.push([key, value]);
  }
  entries.sort(([a], [b]) => a.localeCompare(b));
  return { entries, hidden };
}
