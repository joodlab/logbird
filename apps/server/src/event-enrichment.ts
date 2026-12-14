import { isIP } from 'node:net';
import type { EventRow } from '@logbird/clickhouse';
import Bowser from 'bowser';
import ipaddr from 'ipaddr.js';
import maxmind, { type CityResponse, type Reader } from 'maxmind';

const UA_CACHE_LIMIT = 512;
type ClientColumns = Pick<EventRow, 'client_browser' | 'client_browser_version' | 'client_os' | 'client_os_version' | 'client_device'>;
const clients = new Map<string, ClientColumns>();
// Bowser handles known named bots. Only explicit tokens qualify in the fallback (handset names can end in "bot").
const bot = /\b(?:bot|crawler|spider|slurp|headlesschrome)\b|(?:^|[\s(;])(?:ahrefsbot|semrushbot|googlebot|bingbot)(?=\/\d|[\s;)]|$)/i;
let geoDb: Reader<CityResponse> | undefined;
const bounded = (value: string | undefined, cap: number) => value?.slice(0, cap).replace(/[\uD800-\uDBFF]$/, '');

/** Advisory only: an older database still loads, its locations are just less accurate. */
export const GEOIP_STALE_AFTER_DAYS = 30;
const DAY_MS = 86_400_000;
const warn = (fields: Record<string, unknown>) => console.warn(JSON.stringify({ level: 'warn', ...fields }));
const NOT_MMDB = 'the file is not a valid MMDB database. Supply the extracted .mmdb file, not the downloaded archive.';
const disabled = (reason: 'missing' | 'unreadable' | 'corrupt' | 'unsupported', detail: string, fields?: Record<string, unknown>) =>
  warn({
    event: 'enrichment.geo_disabled',
    reason,
    ...fields,
    message: `Could not load GEOIP_DATABASE_PATH: ${detail} IP geolocation is off; events are still accepted.`,
  });

/** Opens the database once. Every failure is logged with its reason and leaves ingest running without IP lookup. */
export async function loadGeoIp(path: string | undefined) {
  if (!path) return;
  let reader: Reader<CityResponse>;
  try {
    reader = await maxmind.open<CityResponse>(path);
  } catch (error) {
    // File system failures carry an errno code. Anything else comes from the MMDB parser.
    const code = typeof (error as NodeJS.ErrnoException | null)?.code === 'string' ? (error as NodeJS.ErrnoException).code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      disabled('missing', 'no file exists at that path as the server process sees it. In a container, check the mount.', { code });
    } else if (code === 'EISDIR') {
      disabled('unreadable', 'the path is a directory. Docker creates one when the mounted host file does not exist.', { code });
    } else if (code) {
      disabled('unreadable', `the file cannot be read (${code}). Make it a regular file the server user can read.`, { code });
    } else {
      disabled('corrupt', NOT_MMDB);
    }
    return;
  }
  const { databaseType, buildEpoch } = reader.metadata;
  if (typeof databaseType !== 'string') {
    disabled('corrupt', NOT_MMDB);
    return;
  }
  if (!/^(?:GeoIP2|GeoLite2)-(?:City|Country)$/.test(databaseType)) {
    disabled('unsupported', 'the database type is not supported. Supply a GeoIP2 or GeoLite2 City or Country database.', {
      databaseType: bounded(databaseType, 128),
    });
    return;
  }
  geoDb = reader;
  const built = buildEpoch instanceof Date && !Number.isNaN(buildEpoch.getTime()) ? buildEpoch : undefined;
  const builtAt = built?.toISOString().slice(0, 10);
  const ageDays = built ? Math.floor((Date.now() - built.getTime()) / DAY_MS) : undefined;
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'enrichment.geo_loaded',
      databaseType,
      builtAt: builtAt ?? null,
      ageDays: ageDays ?? null,
    }),
  );
  if (ageDays !== undefined && ageDays > GEOIP_STALE_AFTER_DAYS) {
    warn({
      event: 'enrichment.geo_stale',
      databaseType,
      builtAt,
      ageDays,
      message: `The GeoIP database was built more than ${GEOIP_STALE_AFTER_DAYS} days ago. Lookup stays on, but locations drift as addresses are reassigned. Replace the file and restart the server.`,
    });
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
