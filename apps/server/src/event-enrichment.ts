import { isIP } from 'node:net';
import type { EventRow } from '@logbird/clickhouse';
import Bowser from 'bowser';
import ipaddr from 'ipaddr.js';
import maxmind, { type CityResponse, type Reader } from 'maxmind';

const UA_CACHE_LIMIT = 512;
type ClientColumns = Pick<EventRow, 'client_browser' | 'client_browser_version' | 'client_os' | 'client_os_version' | 'client_device'>;
const clients = new Map<string, ClientColumns>();
// Bowser handles known named bots. Only explicit tokens qualify in the fallback (handset names can end in "bot").
const bot = /\b(?:bot|crawler|spider|slurp|headlesschrome)\b/i;
let geoDb: Reader<CityResponse> | undefined;
const bounded = (value: string | undefined, cap: number) => value?.slice(0, cap).replace(/[\uD800-\uDBFF]$/, '');

export async function loadGeoIp(path: string | undefined) {
  if (!path) return;
  try {
    const reader = await maxmind.open<CityResponse>(path);
    if (!/^(?:GeoIP2|GeoLite2)-(?:City|Country)$/.test(reader.metadata.databaseType)) throw new Error('Unsupported GeoIP database type');
    geoDb = reader;
  } catch {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'enrichment.geo_disabled',
        message: 'Could not load GEOIP_DATABASE_PATH. Supply a readable GeoIP2 or GeoLite2 City or Country MMDB file.',
      }),
    );
  }
}

function parseClient(userAgent: string): ClientColumns {
  let browser: ReturnType<typeof Bowser.parse>['browser'] = {};
  let os: ReturnType<typeof Bowser.parse>['os'] = {};
  let type: string | undefined;
  try {
    const parsed = Bowser.parse(userAgent);
    ({ browser, os } = parsed);
    type = parsed.platform.type;
  } catch {
    // A parser failure still yields a device classification and cannot reject the event.
  }
  // These compatibility tokens also appear on newer systems, so the UA cannot establish an OS version.
  const frozenVersion =
    (os.name === 'macOS' && os.version === '10.15.7') ||
    (os.name === 'Windows' && os.version === 'NT 10.0') ||
    (os.name === 'Android' && os.version === '10' && /\bAndroid 10;\s*K[;)]/.test(userAgent));
  return {
    client_browser: bounded(browser.name, 128),
    client_browser_version: bounded(browser.version, 64),
    client_os: bounded(os.name, 128),
    client_os_version: frozenVersion ? undefined : bounded(os.version, 64),
    client_device: bot.test(userAgent) ? 'bot' : (type ?? 'unknown'),
  };
}

function clientFor(userAgent: string) {
  const cached = clients.get(userAgent);
  if (cached) {
    clients.delete(userAgent);
    clients.set(userAgent, cached);
    return cached;
  }
  const parsed = parseClient(userAgent);
  if (clients.size >= UA_CACHE_LIMIT) {
    const oldest = clients.keys().next();
    if (!oldest.done) clients.delete(oldest.value);
  }
  clients.set(userAgent, parsed);
  return parsed;
}

/** Enrich only stored columns. The original payload and immutable receipt identity remain as sent. */
export function enrichEvent(row: EventRow) {
  // normalizeEvent bounds and repairs user_agent before the parser or cache ever sees it.
  const missingBrowser = row.client_browser === undefined && row.client_browser_version === undefined;
  const missingOs = row.client_os === undefined && row.client_os_version === undefined;
  if (row.user_agent && (missingBrowser || missingOs || row.client_device === undefined)) {
    const client = clientFor(row.user_agent);
    if (missingBrowser) {
      row.client_browser = client.client_browser;
      row.client_browser_version = client.client_browser_version;
    }
    if (missingOs) {
      row.client_os = client.client_os;
      row.client_os_version = client.client_os_version;
    }
    row.client_device ??= client.client_device;
  }
  if (!geoDb || !row.ip || row.geo_country !== undefined || row.geo_region !== undefined || row.geo_city !== undefined) return;
  if (!isIP(row.ip)) return;
  try {
    // Process mapped IPv6 as IPv4 before rejecting private, loopback, and other special-use ranges.
    const ip = ipaddr.process(row.ip);
    if (ip.range() !== 'unicast') return;
    const result = geoDb.get(ip.toString());
    const country = result?.country?.iso_code;
    if (country && /^[A-Z]{2}$/.test(country)) row.geo_country = country;
    row.geo_region = bounded(result?.subdivisions?.[0]?.names?.en, 128);
    row.geo_city = bounded(result?.city?.names?.en, 128);
  } catch {
    // Malformed addresses and lookup failures leave the sender's values in place.
  }
}
