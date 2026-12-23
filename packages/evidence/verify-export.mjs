#!/usr/bin/env node
// Checks a Logbird export file against its signed manifest, offline. One file, Node built-ins only and no Logbird code,
// so it can be read and run on its own. What a pass does and does not establish: docs/export-evidence.md.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const TYP = 'logbird-export-manifest+jws';
const FORMATS = ['csv', 'jsonl', 'jsonl-evidence'];
const NEWLINE = 0x0a;
const QUOTE = 0x22;

/** Input that cannot be read as what it should be (exit 2), as opposed to a check that failed (exit 1). */
export class InputError extends Error {}

/** @param {unknown} value @returns {value is Record<string, any>} */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
/** @param {string} text @param {string} what */
function json(text, what) {
  try {
    return JSON.parse(text.trim());
  } catch {
    throw new InputError(`${what} is not valid JSON.`);
  }
}

/**
 * Ed25519 public keys by RFC 7638 thumbprint. The id is recomputed from the key, never read from the file.
 * @param {string} text a JWK Set, one JWK, or a PEM public key
 */
export function readKeys(text) {
  /** @type {import('node:crypto').KeyObject[]} */
  let keys;
  try {
    if (text.includes('-----BEGIN PUBLIC KEY-----')) keys = [createPublicKey(text)];
    else {
      const parsed = json(text, 'The key file');
      keys = (Array.isArray(parsed?.keys) ? parsed.keys : [parsed]).map((/** @type {any} */ key) => createPublicKey({ key, format: 'jwk' }));
    }
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('The key file must be a JWK Set, a JWK or a PEM public key.');
  }
  if (!keys.length) throw new InputError('The key file has no keys.');
  return new Map(
    keys.map((key) => {
      if (key.asymmetricKeyType !== 'ed25519') throw new InputError('Only Ed25519 keys sign export manifests.');
      const { x } = key.export({ format: 'jwk' });
      return [
        createHash('sha256')
          .update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x }))
          .digest('base64url'),
        key,
      ];
    }),
  );
}

/**
 * @param {string} text a compact JWS, or the API's `{ manifest }` answer
 * @param {ReturnType<typeof readKeys>} keys
 * @returns {{ kid: string, manifest: Record<string, any> } | { problem: string }}
 */
export function openManifest(text, keys) {
  let jws = text.trim();
  if (jws.startsWith('{')) jws = String(json(jws, 'The manifest file').manifest ?? '');
  const parts = jws.split('.');
  if (parts.length !== 3 || !parts.every((part) => /^[\w-]+$/.test(part))) throw new InputError('The manifest file is not a compact JWS.');
  const [head, payload, signature] = /** @type {[string, string, string]} */ (parts);
  const decode = (/** @type {string} */ part) => json(Buffer.from(part, 'base64url').toString('utf8'), 'The manifest');
  const header = decode(head);
  // The algorithm is fixed here, never chosen by the file.
  if (header?.alg !== 'EdDSA' || header.typ !== TYP || header.crit !== undefined) throw new InputError('This is not a Logbird export manifest.');
  const key = keys.get(header.kid);
  if (!key) return { problem: `Signed by key ${header.kid}, which is not in the key file you supplied.` };
  if (!verify(null, Buffer.from(`${head}.${payload}`), key, Buffer.from(signature, 'base64url')))
    return { problem: 'The signature does not match: the manifest was changed, or another key signed it.' };
  const manifest = decode(payload);
  if (manifest?.v !== 1) throw new InputError(`Manifest version ${manifest?.v} is not supported by this verifier.`);
  const readable =
    FORMATS.includes(manifest.format) &&
    isObject(manifest.file) &&
    isObject(manifest.range) &&
    isObject(manifest.query) &&
    isObject(manifest.requestedBy) &&
    isObject(manifest.coverage) &&
    Array.isArray(manifest.masks) &&
    Array.isArray(manifest.coverage.limits) &&
    manifest.completion?.state === 'completed';
  if (!readable) throw new InputError('The manifest is signed, but this verifier cannot read its contents.');
  return { kid: header.kid, manifest };
}

/**
 * Why an event contradicts the manifest, or null. Instants are fixed-width UTC text, so they compare as strings.
 * @param {any} event @param {Record<string, any>} manifest
 */
function contradiction(event, manifest) {
  const { range, scope } = manifest;
  if (event?.projectId !== manifest.projectId) return 'belongs to another project';
  if (!(event.timestamp >= range.from && event.timestamp < range.to)) return 'is outside the time range';
  if (!(event.receivedAt <= manifest.receivedBefore)) return 'was received after the export started';
  if (scope) {
    if (event.tenant?.id !== scope.tenantId) return 'is outside the tenant scope';
    if (scope.target && !event.targets?.some((/** @type {any} */ t) => t.type === scope.target.type && t.id === scope.target.id))
      return 'is outside the target scope';
    if (scope.actionPrefixes && !scope.actionPrefixes.some((/** @type {string} */ prefix) => event.action?.startsWith(prefix)))
      return 'is outside the action scope';
  }
  return null;
}

/**
 * One pass over the file, holding at most one line.
 * @param {string} path @param {Record<string, any>} manifest
 */
async function readExport(path, manifest) {
  const hash = createHash('sha256');
  const csv = manifest.format === 'csv';
  let bytes = 0;
  let records = 0;
  let impersonated = 0;
  let quoted = false;
  /** @type {string | null} */
  let mismatch = null;
  /** @type {Buffer[]} */
  let line = [];
  const endRecord = () => {
    records++;
    if (csv) return;
    const text = Buffer.concat(line).toString('utf8');
    line = [];
    if (mismatch) return;
    try {
      const row = JSON.parse(text);
      const event = manifest.format === 'jsonl-evidence' ? row.event : row;
      if (event?.impersonator) impersonated++;
      const reason = contradiction(event, manifest);
      if (reason) mismatch = `Line ${records} ${reason}.`;
    } catch {
      mismatch = `Line ${records} is not valid JSON.`;
    }
  };
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    bytes += chunk.length;
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      // An escaped quote ("") toggles twice, so a line break counts only outside a quoted cell.
      if (csv && chunk[i] === QUOTE) quoted = !quoted;
      if (chunk[i] !== NEWLINE || quoted) continue;
      if (!csv) line.push(chunk.subarray(start, i));
      start = i + 1;
      endRecord();
    }
    if (!csv && start < chunk.length) line.push(chunk.subarray(start));
  }
  return { sha256: hash.digest('hex'), bytes, rows: csv ? Math.max(0, records - 1) : records, impersonated: csv ? null : impersonated, mismatch };
}

/**
 * @param {{ exportPath: string, manifestText: string, keyText: string }} input
 */
export async function verifyExport({ exportPath, manifestText, keyText }) {
  const opened = openManifest(manifestText, readKeys(keyText));
  // Nothing in an unauthenticated manifest is reported or compared.
  if ('problem' in opened) return { ok: false, problems: [opened.problem], kid: null, manifest: null, impersonated: null };
  const { kid, manifest } = opened;
  const actual = await readExport(exportPath, manifest);
  const problems = [];
  if (actual.sha256 !== manifest.file.sha256) problems.push(`SHA-256 differs: the file has ${actual.sha256}, the manifest ${manifest.file.sha256}.`);
  if (actual.bytes !== manifest.file.bytes) problems.push(`Size differs: the file has ${actual.bytes} bytes, the manifest ${manifest.file.bytes}.`);
  if (actual.rows !== manifest.file.rows) problems.push(`Row count differs: the file has ${actual.rows}, the manifest ${manifest.file.rows}.`);
  if (actual.mismatch) problems.push(actual.mismatch);
  return { ok: problems.length === 0, problems, kid, manifest, impersonated: actual.impersonated };
}

const LIMIT_TEXT = /** @type {Record<string, string>} */ ({
  not_client_receipt: 'who saved this file, or when',
  stored_events_only: 'events never received, or deleted before the export',
  event_truth_unverified: 'whether the events are true, or which system sent them',
  filtered: 'events the query filter left out',
  scoped: 'events outside the read scope',
  masked: 'the original values of masked fields',
  normalized_only: 'the original payloads (this format has normalized fields)',
  starts_before_retention: 'older events in the range that retention may already have deleted',
  range_not_ended: 'events of the range received after the export started',
});

/** @param {Awaited<ReturnType<typeof verifyExport>>} result */
export function report({ ok, problems, kid, manifest, impersonated }) {
  if (!manifest) return ['FAILED', ...problems.map((problem) => `  ${problem}`)].join('\n');
  const { range, scope, requestedBy: by, approval } = manifest;
  const contents = manifest.format === 'csv' ? 'not compared with the manifest (CSV)' : 'every row fits the project, range, receive time and scope';
  return [
    ok ? 'OK: this file is the one the manifest describes, and the manifest is signed by the key you supplied.' : 'FAILED',
    ...problems.map((problem) => `  ${problem}`),
    '',
    `Signing key   ${kid}`,
    `Export        ${manifest.exportId} from ${manifest.issuer}, completed ${manifest.completion.at}`,
    `Project       ${manifest.projectId} in workspace ${manifest.workspaceId}`,
    `File          ${manifest.format}, ${manifest.file.rows} events, ${manifest.file.bytes} bytes`,
    `Range         ${range.from} up to ${range.to}, received by ${manifest.receivedBefore}`,
    `Query         ${manifest.query.text || 'none'}`,
    `Scope         ${scope ? JSON.stringify(scope) : 'whole project'}`,
    `Masks         ${manifest.masks.join(', ') || 'none'}`,
    `Requested by  ${by.type} ${by.name} (${by.id})${by.impersonator ? `, impersonated by ${by.impersonator.name} (${by.impersonator.id})` : ''}${by.viewerTokenId ? `, viewer token ${by.viewerTokenId}` : ''}`,
    `Approved by   ${approval ? `${approval.approvedBy.name} (${approval.approvedBy.id}) at ${approval.approvedAt}, request ${approval.requestId}` : 'no approval recorded'}`,
    ...(ok ? [`Contents      ${contents}`] : []),
    ...(ok && impersonated !== null ? [`Impersonated  ${impersonated} events name an impersonator`] : []),
    '',
    'Not established:',
    ...manifest.coverage.limits.map((/** @type {string} */ limit) => `  ${LIMIT_TEXT[limit] ?? limit}`),
    '  that the key belongs to the instance named above: that depends on where you got the key',
  ]
    .map((line) => line.replace(/\p{Cc}/gu, '?')) // Names and queries are user text: no line breaks or terminal codes.
    .join('\n');
}

const USAGE = `Usage: node verify-export.mjs <export file> --manifest <file> --key <file> [--json]

  --manifest  the manifest saved with the export (the JWS, or the API's JSON answer)
  --key       the public key: a JWK Set, a JWK or PEM. Get it from a source you trust, not with the export.

Exit codes: 0 all checks passed, 1 a check failed, 2 the input could not be read.`;

/** @param {string[]} args */
async function main(args) {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { manifest: { type: 'string' }, key: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    });
    if (values.help) {
      console.log(USAGE);
      return 0;
    }
    const [exportPath] = positionals;
    if (!exportPath || positionals.length > 1 || !values.manifest || !values.key) throw new InputError(USAGE);
    const [manifestText, keyText] = await Promise.all([readFile(values.manifest, 'utf8'), readFile(values.key, 'utf8')]);
    const result = await verifyExport({ exportPath, manifestText, keyText });
    console.log(values.json ? JSON.stringify(result, null, 2) : report(result));
    return result.ok ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
