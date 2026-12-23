import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompactSign, calculateJwkThumbprint, exportJWK, exportSPKI, generateKeyPair } from 'jose';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { report, verifyExport } from './verify-export.mjs';

// Keys are made for each run and never leave it. jose signs, so the verifier is checked against an independent JOSE
// implementation; the server's own signer is checked against this verifier in apps/server/src/export-manifest.test.ts.
let dir: string;
let key: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: string;
let kid: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'logbird-evidence-'));
  key = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const jwk = await exportJWK(key.publicKey);
  kid = await calculateJwkThumbprint(jwk);
  jwks = JSON.stringify({ keys: [jwk] });
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const event = (id: string, extra: object = {}) => ({
  id,
  projectId: 'prj_harbour',
  timestamp: '2026-11-03T10:00:00.000Z',
  receivedAt: '2026-11-03T10:00:01.000Z',
  action: 'booking.created',
  tenant: { id: 'biz_5' },
  targets: [{ type: 'website', id: 'site_42' }],
  ...extra,
});
const evidence = (...events: object[]) => events.map((e) => `${JSON.stringify({ exportSchemaVersion: 1, event: e, payload: {} })}\n`).join('');
function manifest(file: string, rows: number, extra: object = {}) {
  return {
    v: 1,
    issuer: 'https://audit.example.test',
    exportId: '0a4d1c1e-5f0e-4c86-9d0e-1f7f3c1c2b3a',
    workspaceId: 'org_harbour',
    projectId: 'prj_harbour',
    format: 'jsonl-evidence',
    exportSchemaVersion: 1,
    file: { sha256: createHash('sha256').update(file).digest('hex'), bytes: Buffer.byteLength(file), rows },
    range: { from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' },
    receivedBefore: '2026-12-01T09:00:00.000Z',
    query: { lang: 'query', text: '' },
    scope: null,
    masks: [],
    requestedBy: { type: 'user', id: 'usr_1', name: 'Lina Haddad', impersonator: null, viewerTokenId: null },
    approval: null,
    completion: { state: 'completed', at: '2026-12-01T09:00:02.000Z' },
    coverage: { retentionDays: 90, limits: ['not_client_receipt', 'stored_events_only', 'event_truth_unverified'] },
    ...extra,
  };
}
const sign = (payload: object, header: object = {}) =>
  new CompactSign(Buffer.from(JSON.stringify(payload)))
    .setProtectedHeader({ alg: 'EdDSA', typ: 'logbird-export-manifest+jws', kid, ...header })
    .sign(key.privateKey);
let files = 0;
async function check(file: string, manifestText: string, keyText = jwks) {
  const exportPath = join(dir, `export-${files++}`);
  await writeFile(exportPath, file);
  return verifyExport({ exportPath, manifestText, keyText });
}

it('accepts the file its manifest describes, with a JWK Set or a PEM key, and counts impersonated events', async () => {
  const file = evidence(event('e1'), event('e2', { impersonator: { id: 'usr_9', name: 'Support' } }));
  const jws = await sign(manifest(file, 2));
  expect(await check(file, jws)).toMatchObject({ ok: true, problems: [], kid, impersonated: 1 });
  expect((await check(file, JSON.stringify({ manifest: jws }), await exportSPKI(key.publicKey))).ok).toBe(true);
});

it('reports a changed byte, a removed line and an added line', async () => {
  const file = evidence(event('e1'), event('e2'));
  const jws = await sign(manifest(file, 2));
  const changed = await check(file.replace('booking.created', 'booking.deleted'), jws);
  expect(changed.ok).toBe(false);
  expect(changed.problems).toHaveLength(1);
  expect(changed.problems[0]).toContain('SHA-256 differs');
  expect((await check(evidence(event('e1')), jws)).problems.join()).toMatch(/SHA-256.*Size.*Row count differs: the file has 1, the manifest 2/);
  expect((await check(file + evidence(event('e3')), jws)).problems.join()).toContain('Row count differs: the file has 3');
});

it('reveals nothing from a manifest it cannot authenticate', async () => {
  const file = evidence(event('e1'));
  const [head, , signature] = (await sign(manifest(file, 1))).split('.');
  const forged = Buffer.from(JSON.stringify(manifest(file, 1, { projectId: 'prj_other' }))).toString('base64url');
  const altered = await check(file, `${head}.${forged}.${signature}`);
  expect(altered).toMatchObject({ ok: false, manifest: null });
  expect(altered.problems[0]).toContain('signature does not match');
  const other = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const unknown = await check(file, await sign(manifest(file, 1)), JSON.stringify(await exportJWK(other.publicKey)));
  expect(unknown.problems[0]).toContain('not in the key file');
});

it('fixes the algorithm and type instead of taking them from the file', async () => {
  const file = evidence(event('e1'));
  const [, payload] = (await sign(manifest(file, 1))).split('.');
  const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'logbird-export-manifest+jws', kid })).toString('base64url');
  await expect(check(file, `${none}.${payload}.AA`)).rejects.toThrow('not a Logbird export manifest');
  await expect(check(file, await sign(manifest(file, 1), { typ: 'JWT' }))).rejects.toThrow('not a Logbird export manifest');
  await expect(check(file, await sign(manifest(file, 1, { v: 2 })))).rejects.toThrow('version 2 is not supported');
});

it.each([
  ['another project', { projectId: 'prj_other' }, {}],
  ['the time range', { timestamp: '2026-12-01T00:00:00.000Z' }, {}],
  ['received after', { receivedAt: '2026-12-01T09:00:00.001Z' }, {}],
  ['tenant scope', { tenant: { id: 'biz_6' } }, { scope: { tenantId: 'biz_5' } }],
  ['target scope', {}, { scope: { tenantId: 'biz_5', target: { type: 'website', id: 'site_43' } } }],
  ['action scope', {}, { scope: { tenantId: 'biz_5', actionPrefixes: ['auth.'] } }],
])('reports a row that contradicts a correctly signed manifest: %s', async (message, row, claims) => {
  const file = evidence(event('e1', row));
  const result = await check(file, await sign(manifest(file, 1, claims)));
  expect(result.ok).toBe(false);
  expect(result.problems).toEqual([expect.stringContaining(message)]);
});

it('prints user text from the manifest on one line, without terminal codes', async () => {
  const file = evidence(event('e1'));
  const requestedBy = { type: 'user', id: 'usr_1', name: 'Lina\nOK: \u001b[2Jfake', impersonator: null, viewerTokenId: null };
  const lines = report(await check(file, await sign(manifest(file, 1, { requestedBy })))).split('\n');
  expect(lines).toContain('Requested by  user Lina?OK: ?[2Jfake (usr_1)');
});

it('counts CSV records, not lines, across quoted line breaks and escaped quotes', async () => {
  const file = 'id,description\n"e1","two\nlines"\n"e2","a ""quoted"" word"\n';
  const result = await check(file, await sign(manifest(file, 2, { format: 'csv' })));
  expect(result).toMatchObject({ ok: true, impersonated: null });
});

it('runs as a command: exit 0, 1 and 2, with what is not established in the report', { timeout: 30_000 }, async () => {
  const file = evidence(event('e1'));
  await writeFile(join(dir, 'cli.jsonl'), file);
  await writeFile(join(dir, 'cli-changed.jsonl'), file.replace('e1', 'e9'));
  await writeFile(join(dir, 'cli.jws'), await sign(manifest(file, 1)));
  await writeFile(join(dir, 'cli-key.json'), jwks);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [join(import.meta.dirname, 'verify-export.mjs'), ...args], { cwd: dir, encoding: 'utf8' });
  const flags = ['--manifest', 'cli.jws', '--key', 'cli-key.json'];
  const ok = run('cli.jsonl', ...flags);
  expect(ok.status, ok.stderr).toBe(0);
  expect(ok.stdout).toContain('OK: this file is the one the manifest describes');
  expect(ok.stdout).toMatch(/Not established:[\s\S]*deleted before the export[\s\S]*where you got the key/);
  expect(run('cli-changed.jsonl', ...flags).status).toBe(1);
  expect(run('missing.jsonl', ...flags).status).toBe(2);
  expect(run('cli.jsonl').status).toBe(2);
});
