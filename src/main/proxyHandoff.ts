import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Default grace window for the replacement Electron process to claim a handed-off proxy. */
export const HANDOFF_GRACE_MS = 60_000;
/** Longer grace in dev builds (matches fork's MaxHandoffGraceMs) to cover proxy/mobile rebuilds. */
export const DEV_HANDOFF_GRACE_MS = 300_000;
const HANDOFF_FILE_MODE = 0o600;
const HANDOFF_CIPHER = 'aes-256-gcm';
const HANDOFF_KEY_DOMAIN = 'spillway.proxy-handoff.v1';
const HANDOFF_IV_BYTES = 12;
const TOKEN_ENVELOPE_PREFIX = 'enc:v1:';

export interface ProxyHandoffState {
  port: number;
  pid: number;
  binaryHash: string;
  envHash: string;
  handoffToken: string;
  lastEventId: string | null;
  expiresAt: string;
}

export interface StartupEnvFingerprintInput {
  path: string;
  captureDir: string;
  captureKey: string;
  configFile: string;
  proxyDir: string;
  port: number;
  allowLan: boolean;
}

/**
 * Deterministic digest of startup-only proxy environment and binding parameters.
 * Any change here requires replacing the running proxy rather than adopting it.
 */
export function computeStartupEnvHash(input: StartupEnvFingerprintInput): string {
  const captureKeyDigest = createHash('sha256').update(input.captureKey).digest('hex');
  return createHash('sha256').update(JSON.stringify({
    path: input.path,
    captureDir: input.captureDir,
    captureKeyDigest,
    configFile: input.configFile,
    proxyDir: input.proxyDir,
    port: input.port,
    allowLan: input.allowLan,
  })).digest('hex');
}

function handoffCipherKey(databaseKey: string): Buffer {
  return createHmac('sha256', Buffer.from(databaseKey, 'hex')).update(HANDOFF_KEY_DOMAIN).digest();
}

function encryptToken(token: string, databaseKey: string): string {
  const iv = randomBytes(HANDOFF_IV_BYTES);
  const cipher = createCipheriv(HANDOFF_CIPHER, handoffCipherKey(databaseKey), iv);
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${TOKEN_ENVELOPE_PREFIX}${iv.toString('hex')}.${tag.toString('hex')}.${ciphertext.toString('hex')}`;
}

function decryptToken(envelope: string, databaseKey: string): string | null {
  if (!envelope.startsWith(TOKEN_ENVELOPE_PREFIX)) return null;
  const parts = envelope.slice(TOKEN_ENVELOPE_PREFIX.length).split('.');
  if (parts.length !== 3) return null;
  const [ivHex, tagHex, ctHex] = parts as [string, string, string];
  try {
    const decipher = createDecipheriv(HANDOFF_CIPHER, handoffCipherKey(databaseKey), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(ctHex, 'hex')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** Persists a pending proxy handoff with `handoffToken` AES-GCM encrypted under `databaseKey` (`0600`). */
export function writeProxyHandoff(file: string, state: ProxyHandoffState, databaseKey: string): void {
  const payload = {
    port: state.port,
    pid: state.pid,
    binaryHash: state.binaryHash,
    envHash: state.envHash,
    handoffToken: encryptToken(state.handoffToken, databaseKey),
    lastEventId: state.lastEventId,
    expiresAt: state.expiresAt,
  };
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: HANDOFF_FILE_MODE });
  if (process.platform !== 'win32') chmodSync(tmp, HANDOFF_FILE_MODE);
  renameSync(tmp, file);
}

export interface ConsumedProxyHandoff {
  state: ProxyHandoffState;
  expired: boolean;
}

/** Atomically claims and deletes `handoff.json`, decrypting its token. Returns null when absent or invalid. */
export function consumeProxyHandoff(file: string, databaseKey: string, now = Date.now()): ConsumedProxyHandoff | null {
  const claimed = `${file}.claiming-${process.pid}-${now}`;
  let readPath = claimed;
  try {
    renameSync(file, claimed);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return null;
    readPath = file;
  }
  let raw: string;
  try {
    raw = readFileSync(readPath, 'utf8');
  } catch {
    return null;
  } finally {
    rmSync(readPath, { force: true });
    if (readPath !== file) rmSync(file, { force: true });
  }
  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return null;
    parsed = value as Record<string, unknown>;
  } catch {
    return null;
  }
  if (
    typeof parsed.port !== 'number' || !Number.isInteger(parsed.port) || parsed.port <= 0 ||
    typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0 ||
    typeof parsed.binaryHash !== 'string' || !parsed.binaryHash ||
    typeof parsed.envHash !== 'string' || !parsed.envHash ||
    typeof parsed.handoffToken !== 'string' ||
    typeof parsed.expiresAt !== 'string' ||
    (parsed.lastEventId !== null && typeof parsed.lastEventId !== 'string')
  ) {
    return null;
  }
  const expiresMs = Date.parse(parsed.expiresAt);
  if (Number.isNaN(expiresMs)) return null;
  const handoffToken = decryptToken(parsed.handoffToken, databaseKey);
  if (!handoffToken) return null;
  return {
    state: {
      port: parsed.port,
      pid: parsed.pid,
      binaryHash: parsed.binaryHash,
      envHash: parsed.envHash,
      handoffToken,
      lastEventId: parsed.lastEventId,
      expiresAt: parsed.expiresAt,
    },
    expired: expiresMs <= now,
  };
}
