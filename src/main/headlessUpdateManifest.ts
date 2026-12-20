// Signed manifest contract for headless Linux tarball updates.
// Erasable TypeScript only: Node runs packaging scripts directly.
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { UPDATE_SIGNATURE_CONTEXT } from '../shared/updateFeed.ts';

const SHA256_HEX = /^[0-9a-f]{64}$/i;
const VERSION_TAG = /^v(\d+(?:\.\d+)*)$/;

export interface HeadlessUpdateManifest {
  version: string;
  tag: string;
  asset: string;
  sha256: string;
  signature: string;
}

export type UnsignedHeadlessManifest = Omit<HeadlessUpdateManifest, 'signature'>;

export const headlessTarballName = (arch: string): string => `spillway-headless-linux-${arch}.tar.gz`;
export const headlessManifestName = (arch: string): string => `update-headless-linux-${arch}.json`;

/** Extracts the dotted numeric version from a `vX.Y.Z` tag, or null. */
export const tagVersion = (tag: string): string | null => VERSION_TAG.exec(tag)?.[1] ?? null;

/** Negative when `a` is older than `b`, positive when newer, 0 when equal. */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Canonical byte payload signed with Ed25519 for headless tarball releases. */
export function headlessManifestMessage(
  fields: Pick<HeadlessUpdateManifest, 'version' | 'asset' | 'sha256'>,
  context = UPDATE_SIGNATURE_CONTEXT,
): Buffer {
  return Buffer.from(`${context}:headless:${fields.version}:${fields.asset}:${fields.sha256}`, 'utf8');
}

export function signHeadlessManifest(
  manifest: UnsignedHeadlessManifest,
  privateKeyPem: string,
  context = UPDATE_SIGNATURE_CONTEXT,
): HeadlessUpdateManifest {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Update signing key must be an Ed25519 key');
  const signature = sign(null, headlessManifestMessage(manifest, context), key).toString('base64');
  return { ...manifest, signature };
}

export function verifyHeadlessManifest(
  manifest: HeadlessUpdateManifest,
  publicKeyPem: string,
  context = UPDATE_SIGNATURE_CONTEXT,
): boolean {
  if (!publicKeyPem.trim()) return false;
  if (!manifest.version || !manifest.tag || !manifest.asset || !manifest.signature) return false;
  if (!SHA256_HEX.test(manifest.sha256)) return false;
  try {
    const key = createPublicKey(publicKeyPem);
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return verify(null, headlessManifestMessage(manifest, context), key, Buffer.from(manifest.signature, 'base64'));
  } catch {
    return false;
  }
}

export function parseHeadlessManifest(raw: string): HeadlessUpdateManifest {
  const parsed = JSON.parse(raw) as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid headless update manifest');
  const { version, tag, asset, sha256, signature } = parsed;
  if (
    typeof version !== 'string' || !version
    || typeof tag !== 'string' || !tag
    || typeof asset !== 'string' || !asset
    || typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)
    || typeof signature !== 'string' || !signature
  ) {
    throw new Error('Malformed headless update manifest fields');
  }
  return { version, tag, asset, sha256: sha256.toLowerCase(), signature };
}
