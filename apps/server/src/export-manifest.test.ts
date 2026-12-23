import { generateKeyPairSync } from 'node:crypto';
import { exportManifestLimitSchema } from '@logbird/contracts';
import { expect, it, vi } from 'vitest';
import { openManifest, readKeys, report } from '../../../packages/evidence/verify-export.mjs';

vi.mock('./env', () => ({ env: {} }));
vi.mock('@logbird/database', () => ({ auditNamespace: () => '{qa-manifest-unit}' }));

import { buildExportManifest } from './export-manifest';
import { loadManifestSigner } from './manifest-signer';

const privateKey = (type: 'ed25519' | 'x25519') =>
  (type === 'ed25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('x25519')).privateKey
    .export({ format: 'der', type: 'pkcs8' })
    .toString('base64');

const record = (file: object = {}, metadata: object = {}) => ({
  occurredAt: '2026-12-01T09:00:02.000Z',
  actor: { type: 'user', id: 'usr_1', name: 'Lina Haddad' },
  metadata: {
    ...metadata,
    export: {
      exportId: '0a4d1c1e-5f0e-4c86-9d0e-1f7f3c1c2b3a',
      projectId: 'prj_harbour',
      format: 'jsonl-evidence',
      schemaVersion: 1,
      query: '',
      lang: 'query',
      receivedBefore: '2026-12-01T09:00:00.000Z',
      from: '2026-11-01T00:00:00.000Z',
      to: '2026-12-01T00:00:00.000Z',
      rows: 2,
      bytes: 100,
      sha256: 'a'.repeat(64),
      ...file,
    },
  },
});
const facts = { issuer: 'https://audit.example.test', workspaceId: 'org_harbour', retentionDays: 90 };
const always = ['not_client_receipt', 'stored_events_only', 'event_truth_unverified'];

it('signs a manifest the standalone verifier opens with the published key', () => {
  const signer = loadManifestSigner(privateKey('ed25519'));
  const manifest = buildExportManifest(record(), facts);
  const jws = signer.sign(manifest);
  expect(openManifest(jws, readKeys(JSON.stringify({ keys: [signer.publicKey] })))).toEqual({ kid: signer.kid, manifest });
  expect(signer.publicKey).not.toHaveProperty('d');
  const other = loadManifestSigner(privateKey('ed25519'));
  expect(openManifest(jws, readKeys(JSON.stringify(other.publicKey)))).toHaveProperty('problem');
});

it('refuses anything but an Ed25519 private key, without quoting it', () => {
  expect(() => loadManifestSigner(privateKey('x25519'))).toThrow('must be Ed25519');
  expect(() => loadManifestSigner('bm90IGEga2V5')).toThrow();
});

it('states only the limits that apply', () => {
  const limits = (...args: Parameters<typeof record>) => buildExportManifest(record(...args), facts).coverage.limits;
  expect(limits()).toEqual(always);
  expect(limits({ query: 'action:booking.*' })).toEqual([...always, 'filtered']);
  expect(limits({ format: 'csv' })).toEqual([...always, 'normalized_only']);
  expect(limits({ from: '2026-08-01T00:00:00.000Z' })).toEqual([...always, 'starts_before_retention']);
  expect(limits({ to: '2026-12-02T00:00:00.000Z' })).toEqual([...always, 'range_not_ended']);
  const access = { apiKeyId: 'key_1', jti: 'tok_1', scope: { tenantId: 'biz_5', mask: ['ip' as const] } };
  const scoped = buildExportManifest(record({ format: 'jsonl' }, { access }), facts);
  expect(scoped).toMatchObject({ scope: access.scope, masks: ['ip'], requestedBy: { viewerTokenId: 'tok_1', impersonator: null } });
  expect(scoped.coverage.limits).toEqual([...always, 'scoped', 'masked', 'normalized_only']);
});

it('has words for every limit in the standalone verifier, which cannot import the contract', () => {
  const manifest = buildExportManifest(record(), facts);
  const coverage = { ...manifest.coverage, limits: exportManifestLimitSchema.options };
  const lines = report({ ok: true, problems: [], kid: 'key', manifest: { ...manifest, coverage }, impersonated: 0 }).split('\n');
  for (const limit of exportManifestLimitSchema.options) expect(lines).not.toContain(`  ${limit}`);
});
