import { read } from '@logbird/clickhouse';
import { eventDetailSchema, facetResponseSchema, ingestResponseSchema, searchResponseSchema } from '@logbird/contracts';
import { prisma } from '@logbird/database';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { app } from './app';
import { clickhouse } from './clickhouse';
import { loadGeoIp } from './event-enrichment';
import { type ImmutableFixture, immutableFixture } from './immutable-fixture';
import { generateApiKey } from './keys';
import { serializeView } from './serialize';

const chrome = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const safari =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const cubot = 'Mozilla/5.0 (Linux; Android 10; CUBOT X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const base = { action: 'qa.article.read', tenant: { id: 'qa-tenant' } };
const fixtureIp = '81.2.69.142'; // London in MaxMind's public GeoIP2-City-Test.mmdb fixture.
const range = { from: new Date(Date.now() - 3_600_000).toISOString(), to: new Date(Date.now() + 120_000).toISOString() };
const reader = generateApiKey('read');
const masked = generateApiKey('read', true);
let f: ImmutableFixture;

beforeAll(async () => {
  f = await immutableFixture('qa-enrichment');
  await prisma.apiKey.createMany({
    data: [
      { projectId: f.project, name: 'QA read', kind: 'read', hash: reader.hash, prefix: reader.prefix },
      {
        projectId: f.project,
        name: 'QA masked',
        kind: 'read',
        hash: masked.hash,
        prefix: masked.prefix,
        scope: { tenantId: 'qa-tenant', mask: ['ip', 'user_agent'] },
      },
    ],
  });
});
afterAll(async () => {
  await f?.cleanup();
});

const get = (path: string, secret = reader.secret) => app.request(path, { headers: { Authorization: `Bearer ${secret}` } });
const search = (q: string, secret = reader.secret) => get(`/v1/events?${new URLSearchParams({ ...range, q })}`, secret);
const facets = (field: string, secret = reader.secret, by?: string) =>
  get(`/v1/facets?${new URLSearchParams({ ...range, field, ...(by ? { by } : {}) })}`, secret);
const post = async (events: unknown, count: number) => {
  const response = await f.post(events, 0, { 'User-Agent': safari, 'X-Forwarded-For': fixtureIp });
  expect(response.status).toBe(202);
  expect(ingestResponseSchema.parse(await response.json())).toMatchObject({ accepted: count, rejected: [] });
};

it('enriches fresh events, preserves sender fields and evidence, and filters stored client values', async () => {
  const desktop = {
    ...base,
    id: 'desktop',
    context: { userAgent: chrome, ip: fixtureIp, client: { os: { name: 'Sender OS' } } },
  };
  const events = [
    desktop,
    { ...base, id: 'mobile', context: { userAgent: safari } },
    { ...base, id: 'cubot', context: { userAgent: cubot } },
    { ...base, id: 'crawler', context: { userAgent: 'Googlebot/2.1 (+http://www.google.com/bot.html)' } },
    { ...base, id: 'garbage', context: { userAgent: 'x'.repeat(1500) } },
    { ...base, id: 'headers-only' },
  ];
  await post(events, events.length);
  await post([desktop], 1);
  const rows = await read(
    clickhouse,
    'SELECT event_id, client_browser, client_os, client_device, geo_country FROM events WHERE project_id={p:String} ORDER BY event_id',
    { p: f.project },
  );
  expect(rows).toEqual([
    { event_id: 'crawler', client_browser: 'Googlebot', client_os: '', client_device: 'bot', geo_country: '' },
    { event_id: 'cubot', client_browser: 'Chrome', client_os: 'Android', client_device: 'mobile', geo_country: '' },
    { event_id: 'desktop', client_browser: 'Chrome', client_os: 'Sender OS', client_device: 'desktop', geo_country: '' },
    { event_id: 'garbage', client_browser: '', client_os: '', client_device: 'unknown', geo_country: '' },
    { event_id: 'headers-only', client_browser: '', client_os: '', client_device: '', geo_country: '' },
    { event_id: 'mobile', client_browser: 'Safari', client_os: 'iOS', client_device: 'mobile', geo_country: '' },
  ]);
  const detail = eventDetailSchema.parse(await (await get('/v1/events/desktop')).json());
  expect(detail.payload).toEqual(desktop);
  expect(detail.event.context.client).toEqual({
    browser: { name: 'Chrome', version: '131.0.0.0' },
    os: { name: 'Sender OS' },
    device: 'desktop',
  });
  const garbage = eventDetailSchema.parse(await (await get('/v1/events/garbage')).json());
  expect(garbage.event.context.userAgent).toHaveLength(1024);
  expect(garbage.event.context.client).toEqual({ device: 'unknown' });
  for (const q of ['client.browser:Safari', 'client.os:iOS', 'client.device:mobile client.os:iOS']) {
    const results = searchResponseSchema.parse(await (await search(q)).json());
    expect(results.data.map((event) => event.id)).toEqual(['mobile']);
  }
  const mobile = searchResponseSchema.parse(await (await search('client.device:mobile')).json());
  expect(mobile.data.map((event) => event.id).sort()).toEqual(['cubot', 'mobile']);
  expect(facetResponseSchema.parse(await (await facets('client.device')).json()).values).toContainEqual(
    expect.objectContaining({ value: 'bot', count: 1 }),
  );
});

it('keeps ingest available when the GeoIP database cannot be opened', async () => {
  const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);
  try {
    await loadGeoIp('missing-qa-geoip-directory/missing.mmdb');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not load GEOIP_DATABASE_PATH'));
  } finally {
    warn.mockRestore();
  }
  await post([{ ...base, id: 'geo-unavailable', context: { ip: fixtureIp } }], 1);
  const detail = eventDetailSchema.parse(await (await get('/v1/events/geo-unavailable')).json());
  expect(detail.event.context.geo).toBeUndefined();
});

it('searches a migrated saved view at the original 4096-byte limit', async () => {
  const baseQuery = 'geo.city:London -attr.padding:""';
  const q = `geo.city:London -attr.padding:"${'x'.repeat(4096 - baseQuery.length)}"`;
  expect(Buffer.byteLength(q)).toBe(4096);
  const { state } = serializeView({
    id: 'qa-limited-view',
    projectId: f.project,
    name: 'QA limited view',
    description: null,
    createdById: null,
    createdBy: null,
    createdAt: new Date(),
    state: { q, legacyEnrichmentQuery: true },
  });
  await post(
    [
      { ...base, id: 'legacy-attribute', geo: { city: 'London' } },
      { ...base, id: 'enriched-column', context: { geo: { city: 'London' } } },
    ],
    2,
  );
  expect(state.q).toBe(`attr.${q}`);
  const response = await search(state.q ?? '');
  expect(response.status).toBe(200);
  expect(searchResponseSchema.parse(await response.json()).data.map(({ id }) => id)).toEqual(['legacy-attribute']);
  expect((await search(`${state.q} x`)).status).toBe(422);
  const oversizedValue = await search(`action:"${'x'.repeat(4096)} attr.geo.city:London"`);
  expect(oversizedValue.status).toBe(422);
});

it('masks client and location in output, predicates and both facet dimensions', async () => {
  await post(
    [
      {
        ...base,
        id: 'masked-event',
        context: { ip: fixtureIp, userAgent: chrome, geo: { country: 'FR', region: 'Île-de-France', city: 'Paris' } },
        'Context.Geo.city': 'Paris',
        'Context.Client.device': 'desktop',
      },
    ],
    1,
  );
  const detail = eventDetailSchema.parse(await (await get('/v1/events/masked-event', masked.secret)).json());
  expect(detail.payload).toBeNull();
  expect(detail.event.context).toMatchObject({ ip: '', userAgent: '' });
  expect(detail.event.context.geo).toBeUndefined();
  expect(detail.event.context.client).toBeUndefined();
  expect(Object.keys(detail.event.attributes)).toEqual([]);
  const results = searchResponseSchema.parse(await (await search('id:masked-event', masked.secret)).json());
  expect(results.data[0]?.context).toEqual(detail.event.context);
  for (const field of ['geo.country', 'geo.region', 'geo.city', 'client.device', 'attr.Context.Geo.city', 'attributes.context.client.device']) {
    const response = await search(`action:qa.article.read OR -${field}:*`, masked.secret);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_query', details: { reason: 'not_allowed' } } });
    expect((await facets(field, masked.secret)).status).toBe(422);
    expect((await facets('action', masked.secret, field)).status).toBe(422);
  }
});

it.skipIf(!process.env.LOGBIRD_TEST_CITY_MMDB)('looks up a public fixture IP, preserves partial locations, and skips private addresses', async () => {
  await loadGeoIp(process.env.LOGBIRD_TEST_CITY_MMDB);
  const examples = [
    { ...base, id: 'geo-public', context: { ip: fixtureIp, geo: { city: 'Sender City' } } },
    { ...base, id: 'geo-mapped', context: { ip: `::ffff:${fixtureIp}` } },
    { ...base, id: 'geo-headers-only' },
    ...['127.0.0.1', '192.168.1.1', '::1', '::ffff:10.0.0.1', 'fd00::1', 'invalid-ip'].map((ip, n) => ({
      ...base,
      id: `geo-other-${n}`,
      context: { ip },
    })),
  ];
  await post(examples, examples.length);
  const rows = await read(
    clickhouse,
    "SELECT event_id, geo_country, geo_region, geo_city FROM events WHERE project_id={p:String} AND startsWith(event_id, 'geo-') ORDER BY event_id",
    { p: f.project },
  );
  expect(rows).toContainEqual({ event_id: 'geo-public', geo_country: '', geo_region: '', geo_city: 'Sender City' });
  expect(rows).toContainEqual({ event_id: 'geo-mapped', geo_country: 'GB', geo_region: 'England', geo_city: 'London' });
  expect(rows).toContainEqual({ event_id: 'geo-headers-only', geo_country: '', geo_region: '', geo_city: '' });
  for (let n = 0; n < 6; n++) expect(rows).toContainEqual({ event_id: `geo-other-${n}`, geo_country: '', geo_region: '', geo_city: '' });
  const result = searchResponseSchema.parse(await (await search('geo.country:GB geo.region:England geo.city:London')).json());
  expect(result.data.map((event) => event.id)).toEqual(['geo-mapped']);
  expect(result.data[0]?.context.geo).toEqual({ country: 'GB', region: 'England', city: 'London' });
  const resultFacets = facetResponseSchema.parse(await (await facets('geo.country', reader.secret, 'geo.city')).json());
  expect(resultFacets.values).toContainEqual(expect.objectContaining({ value: 'GB', count: 1 }));
});
