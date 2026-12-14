import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  apiKeySchema,
  contextInputSchema,
  createApiKeySchema,
  createSavedViewSchema,
  entityListQuerySchema,
  eventInputSchema,
  eventSchema,
  facetQuerySchema,
  liveQuerySchema,
  rollApiKeySchema,
  routes,
  viewerTokenRequestSchema,
  workspaceNameSuggestionSchema,
} from './index';

it('keeps the device vocabulary open', () => {
  expect(contextInputSchema.parse({ client: { device: 'future-device' } }).client?.device).toBe('future-device');
});

it('keeps producer extensions on ingest and projects only normalized enrichment fields on reads', () => {
  const context = {
    client: { browser: { name: 'Example', channel: 'beta' }, os: { version: '14', build: 7 }, device: 'tv', features: ['hdr'] },
    geo: { country: 'TN', siteCode: 'office-2' },
  };
  expect(eventInputSchema.parse({ action: 'app.opened', context }).context).toEqual(context);
  expect(eventSchema.shape.context.pick({ client: true, geo: true }).parse(context)).toEqual({
    client: { browser: { name: 'Example' }, os: { version: '14' }, device: 'tv' },
    geo: { country: 'TN' },
  });
  expect(contextInputSchema.safeParse({ client: { browser: { version: 42 } } }).success).toBe(false);
  expect(contextInputSchema.safeParse({ geo: { country: 'TUN' } }).success).toBe(false);
});

it('lists a directory by an exact id, an empty-type record included (#285)', () => {
  expect(entityListQuerySchema.parse({ kind: 'target', id: ':7', limit: '1' })).toMatchObject({ id: ':7', limit: 1 });
  expect(entityListQuerySchema.parse({ kind: 'target' })).not.toHaveProperty('id');
  expect(entityListQuerySchema.safeParse({ kind: 'target', id: 'x'.repeat(1025) }).success).toBe(false);
});

it('describes enrichment masks in the public viewer token schema', () => {
  const policy = JSON.stringify(z.toJSONSchema(viewerTokenRequestSchema));
  for (const text of ['removes `context.geo`', 'removes `context.client`', '`geo.*` fields', '`client.*` fields']) expect(policy).toContain(text);
});

const key = {
  id: 'key_1',
  projectId: 'proj_1',
  name: 'QA reader',
  kind: 'read',
  prefix: 'lb_read_AbCd',
  createdAt: '2026-11-08T10:00:00.000Z',
  createdBy: null,
  lastUsedAt: '2026-11-08T10:05:00.000Z',
  revokedAt: null,
  scope: null,
  embedOrigins: [],
  expiresAt: null,
};

describe('#63 / #65 contract additions', () => {
  it('API keys carry the last-used client and the key a rolled key replaces', () => {
    expect(apiKeySchema.parse({ ...key, lastUsedUserAgent: 'curl/8.4.0', replacesKeyId: 'key_0' })).toMatchObject({
      lastUsedUserAgent: 'curl/8.4.0',
      replacesKeyId: 'key_0',
    });
    expect(apiKeySchema.safeParse(key).success).toBe(false);
  });

  it('saved views may label entity terms with display names, bounded', () => {
    const state = { q: 'tenant:biz_5', range: '7d', labels: [{ field: 'tenant', value: 'biz_5', label: 'Bayt Al Rimal' }] };
    expect(createSavedViewSchema.parse({ name: 'Bayt Al Rimal — last 7 days', description: null, state }).state.labels).toHaveLength(1);
    expect(
      createSavedViewSchema.safeParse({ name: 'x', description: null, state: { labels: [{ field: 'attr.x', value: 'a', label: 'b' }] } }).success,
    ).toBe(false);
    const many = Array.from({ length: 21 }, (_, i) => ({ field: 'actor', value: `usr_${i}`, label: `Person ${i}` }));
    expect(createSavedViewSchema.safeParse({ name: 'x', description: null, state: { labels: many } }).success).toBe(false);
    // Views saved before labels existed stay valid.
    expect(createSavedViewSchema.safeParse({ name: 'x', description: null, state: { q: 'outcome:failure' } }).success).toBe(true);
  });

  it('declares the roll and workspace-name routes', () => {
    expect(routes.keys.roll).toEqual({ method: 'POST', path: '/api/projects/:projectId/keys/:keyId/roll', auth: 'session' });
    expect(routes.workspaceNameSuggestion).toEqual({ method: 'GET', path: '/api/onboarding/workspace-name', auth: 'session' });
    expect(workspaceNameSuggestionSchema.parse({ name: null })).toEqual({ name: null });
  });
});

describe('#138 scoped read contract', () => {
  it('requires a scope exactly on scoped-read keys and origins only on read kinds', () => {
    const scope = { tenantId: 'biz_5', target: { type: 'website', id: 'site_42' } };
    expect(createApiKeySchema.safeParse({ name: 'x', kind: 'scoped-read', scope }).success).toBe(true);
    expect(createApiKeySchema.safeParse({ name: 'x', kind: 'scoped-read' }).success).toBe(false);
    expect(createApiKeySchema.safeParse({ name: 'x', kind: 'read', scope }).success).toBe(false);
    expect(createApiKeySchema.safeParse({ name: 'x', kind: 'ingest', embedOrigins: ['https://cms.example.com'] }).success).toBe(false);
    expect(createApiKeySchema.safeParse({ name: 'x', kind: 'read', embedOrigins: ['https://CMS.example.com/'] }).success).toBe(false);
    expect(createApiKeySchema.safeParse({ name: 'x', kind: 'scoped-read', scope: { tenantId: 'b', extra: 1 } }).success).toBe(false);
    // Scope ids must be in stored form: no surrounding whitespace, NUL or invalid Unicode, under the stored caps.
    for (const tenantId of [
      ' biz_5',
      'biz_5 ',
      `biz${String.fromCharCode(0xff_fd)}`,
      `biz${String.fromCharCode(0xd8_00)}`,
      `a${String.fromCharCode(0)}b`,
      'x'.repeat(251),
    ])
      expect(createApiKeySchema.safeParse({ name: 'x', kind: 'scoped-read', scope: { tenantId } }).success, JSON.stringify(tenantId)).toBe(false);
    expect(createApiKeySchema.safeParse({ name: 'x', kind: 'scoped-read', scope: { tenantId: 'x'.repeat(250) } }).success).toBe(true);
    expect(
      createApiKeySchema.safeParse({ name: 'x', kind: 'scoped-read', scope: { tenantId: 'b', actionPrefixes: ['a'.repeat(191)] } }).success,
    ).toBe(false);
    expect(
      createApiKeySchema.safeParse({ name: 'x', kind: 'scoped-read', scope: { tenantId: 'b', target: { type: 't'.repeat(61), id: 'i' } } }).success,
    ).toBe(false);
  });
  it('bounds viewer-token lifetimes and keeps roll bodies strict', () => {
    expect(viewerTokenRequestSchema.parse({ scope: { tenantId: 'b' } }).ttlSeconds).toBe(900);
    expect(viewerTokenRequestSchema.safeParse({ scope: { tenantId: 'b' }, ttlSeconds: 3601 }).success).toBe(false);
    expect(viewerTokenRequestSchema.safeParse({ scope: { tenantId: 'b' }, ttlSeconds: 59 }).success).toBe(false);
    expect(rollApiKeySchema.safeParse({}).success).toBe(true);
    expect(rollApiKeySchema.safeParse({ expiresAt: '2027-01-01T00:00:00Z' }).success).toBe(true);
    expect(rollApiKeySchema.safeParse({ scope: { tenantId: 'b' } }).success).toBe(false);
  });
});

describe('#180 facet attribute paths', () => {
  it('allows a paired record filter while grouping by stored fields and attribute keys', () => {
    const query = { field: 'target.type', q: 'record:page:7' };
    expect(facetQuerySchema.safeParse(query).success).toBe(true);
    expect(facetQuerySchema.safeParse({ ...query, by: 'attr.record' }).success).toBe(true);
    expect(facetQuerySchema.safeParse({ ...query, field: 'record' }).success).toBe(false);
    expect(facetQuerySchema.safeParse({ ...query, by: 'record' }).success).toBe(false);
  });

  it('bounds the stored path the same way for both aliases and both facet levels', () => {
    for (const prefix of ['attr.', 'attributes.'])
      for (const level of ['field', 'by'] as const) {
        const base = { field: 'tenant', [level]: '' };
        expect(facetQuerySchema.safeParse({ ...base, [level]: prefix + 'a'.repeat(4096) }).success, `${prefix} ${level} 4096`).toBe(true);
        expect(facetQuerySchema.safeParse({ ...base, [level]: prefix + 'a'.repeat(4097) }).success, `${prefix} ${level} 4097`).toBe(false);
      }
  });
});

describe('liveQuerySchema (#76)', () => {
  const since = '2026-01-01T00:00:00.000Z';
  it('keeps the existing polling request valid and unchanged', () => {
    expect(liveQuerySchema.parse({ since })).toEqual({ since, limit: 50 });
    expect(liveQuerySchema.parse({ since, limit: '200', q: 'action:x' })).toMatchObject({ since, limit: 200, q: 'action:x' });
    expect(liveQuerySchema.safeParse({ since, limit: '201' }).success).toBe(false);
  });
  it('takes the keyset of the previous answer only as a pair', () => {
    expect(liveQuerySchema.parse({ since, beforeReceivedAt: since, beforeId: 'evt_1' })).toMatchObject({
      beforeReceivedAt: since,
      beforeId: 'evt_1',
    });
    expect(liveQuerySchema.safeParse({ since, beforeReceivedAt: since }).success).toBe(false);
    expect(liveQuerySchema.safeParse({ since, beforeId: 'evt_1' }).success).toBe(false);
    expect(liveQuerySchema.safeParse({ since, beforeReceivedAt: 'yesterday', beforeId: 'evt_1' }).success).toBe(false);
  });
});
