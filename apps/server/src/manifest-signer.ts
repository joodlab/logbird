import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { EXPORT_MANIFEST_TYP, type ExportManifest, type IntegrityKeys } from '@logbird/contracts';

const base64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');

/** `encoded`: base64 of a PKCS#8 DER Ed25519 private key. Throws without quoting it when it is anything else. */
export function loadManifestSigner(encoded: string) {
  const key = createPrivateKey({ key: Buffer.from(encoded, 'base64'), format: 'der', type: 'pkcs8' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The signing key must be Ed25519');
  const { x } = createPublicKey(key).export({ format: 'jwk' }) as { x: string };
  // RFC 7638 thumbprint: the key names itself, so a verifier can recompute the id from its own copy of the key.
  const kid = createHash('sha256')
    .update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x }))
    .digest('base64url');
  const publicKey: IntegrityKeys['keys'][number] = { kty: 'OKP', crv: 'Ed25519', x, kid, alg: 'EdDSA', use: 'sig' };
  return {
    kid,
    publicKey,
    /** Compact JWS (RFC 7515). The signature covers these exact bytes, so nothing needs a canonical JSON form. */
    sign(manifest: ExportManifest) {
      const input = `${base64url(JSON.stringify({ alg: 'EdDSA', typ: EXPORT_MANIFEST_TYP, kid }))}.${base64url(JSON.stringify(manifest))}`;
      return `${input}.${base64url(sign(null, Buffer.from(input), key))}`;
    },
  };
}
