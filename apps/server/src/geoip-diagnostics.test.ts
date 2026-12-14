import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GEOIP_STALE_AFTER_DAYS, loadGeoIp } from './event-enrichment';

const dir = mkdtempSync(join(tmpdir(), 'qa-geoip-diagnostics-'));
const DAY_MS = 86_400_000;
const text = (value: string) => Buffer.concat([Buffer.from([0x40 | Buffer.byteLength(value)]), Buffer.from(value)]);
const uint = (control: number[], value: number, bytes: number) => {
  const out = Buffer.alloc(bytes);
  out.writeUIntBE(value, 0, bytes);
  return Buffer.concat([Buffer.from(control), out]);
};

/** An empty but well-formed MMDB: no networks, only the metadata the loader reads. Nothing is downloaded. */
function fixture(name: string, databaseType: string, builtDaysAgo: number) {
  const entries = [
    [text('binary_format_major_version'), uint([0xa0 | 2], 2, 2)],
    [text('binary_format_minor_version'), uint([0xa0 | 2], 0, 2)],
    [text('build_epoch'), uint([6, 2], Math.floor((Date.now() - builtDaysAgo * DAY_MS) / 1000), 6)],
    [text('database_type'), text(databaseType)],
    [text('ip_version'), uint([0xa0 | 2], 6, 2)],
    [text('node_count'), uint([0xc0 | 4], 0, 4)],
    [text('record_size'), uint([0xa0 | 2], 24, 2)],
  ];
  const marker = Buffer.from('ABCDEF4D61784D696E642E636F6D', 'hex');
  const path = join(dir, name);
  writeFileSync(path, Buffer.concat([Buffer.alloc(16), marker, Buffer.from([0xe0 | entries.length]), ...entries.flat()]));
  return path;
}

const spy = (method: 'warn' | 'log') => vi.spyOn(console, method).mockImplementation(() => undefined);
let warn: ReturnType<typeof spy>;
let info: ReturnType<typeof spy>;
const lines = (logged: ReturnType<typeof spy>) => logged.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);

beforeEach(() => {
  // Only the clock is fixed; file reads use real timers.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-14T12:00:00Z') });
  warn = spy('warn');
  info = spy('log');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('stays silent when no path is configured', async () => {
  await loadGeoIp(undefined);
  await loadGeoIp('');
  expect(warn).not.toHaveBeenCalled();
  expect(info).not.toHaveBeenCalled();
});

it('logs the type and build date of a supported database', async () => {
  await loadGeoIp(fixture('fresh.mmdb', 'GeoLite2-City', 3));
  expect(lines(info)).toEqual([{ level: 'info', event: 'enrichment.geo_loaded', databaseType: 'GeoLite2-City', builtAt: '2026-12-11', ageDays: 3 }]);
  expect(warn).not.toHaveBeenCalled();
});

it('keeps an old database loaded and advises replacing it', async () => {
  const ageDays = GEOIP_STALE_AFTER_DAYS + 15;
  await loadGeoIp(fixture('stale.mmdb', 'GeoIP2-Country', ageDays));
  expect(lines(info)).toEqual([expect.objectContaining({ event: 'enrichment.geo_loaded', databaseType: 'GeoIP2-Country', ageDays })]);
  expect(lines(warn)).toEqual([
    expect.objectContaining({
      level: 'warn',
      event: 'enrichment.geo_stale',
      databaseType: 'GeoIP2-Country',
      ageDays,
      message: expect.stringContaining('Replace the file'),
    }),
  ]);
});

it('does not advise at the staleness boundary', async () => {
  await loadGeoIp(fixture('boundary.mmdb', 'GeoLite2-Country', GEOIP_STALE_AFTER_DAYS));
  expect(lines(info)).toHaveLength(1);
  expect(warn).not.toHaveBeenCalled();
});

it.each([
  ['missing', () => join(dir, 'absent.mmdb'), { code: 'ENOENT' }],
  ['missing', () => join(fixture('file.mmdb', 'GeoLite2-City', 1), 'nested.mmdb'), {}],
  [
    'unreadable',
    () => {
      const path = join(dir, 'directory.mmdb');
      mkdirSync(path, { recursive: true });
      return path;
    },
    { code: 'EISDIR' },
  ],
  [
    'corrupt',
    () => {
      const path = join(dir, 'garbage.mmdb');
      writeFileSync(path, 'qa: not a database');
      return path;
    },
    {},
  ],
  [
    'corrupt',
    () => {
      const path = join(dir, 'archive.mmdb');
      writeFileSync(path, Buffer.from([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0]));
      return path;
    },
    {},
  ],
  ['unsupported', () => fixture('asn.mmdb', 'GeoLite2-ASN', 1), { databaseType: 'GeoLite2-ASN' }],
])('reports a %s database without throwing', async (reason, path, fields) => {
  await expect(loadGeoIp(path())).resolves.toBeUndefined();
  expect(info).not.toHaveBeenCalled();
  expect(lines(warn)).toEqual([
    expect.objectContaining({
      level: 'warn',
      event: 'enrichment.geo_disabled',
      reason,
      ...fields,
      message: expect.stringMatching(/^Could not load GEOIP_DATABASE_PATH: .* IP geolocation is off; events are still accepted\.$/),
    }),
  ]);
});
