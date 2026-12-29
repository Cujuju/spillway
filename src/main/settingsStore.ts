import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeSettings, type AppSettings } from '@shared/settings';
import type { MobilePhone } from '@shared/mobileCompanion';
import { WEB_PIN } from '@shared/webAccess';
import { appPaths } from './paths';
import { hostRuntime } from './runtime';
import { validateClickHouseCredentials, type ClickHouseCredentials } from '@shared/clickhouse';
import type { WebLanIdentity } from './webLan';
import type { StoredWebLink } from './webLinks';
import { isValidEarlyResetKey, type EarlyResetKey } from '@shared/earlyResets';
import { ACTIVITY_ORIGIN, type QuotaActivityStyle } from '@shared/mobileQuotaActivity';

type StoredMobilePhone = MobilePhone & { tokenHash: string };
/** Owed pushes. `retire`: end, then start (near iOS's limit). `due`: start. `sent`: started, awaiting the phone's registration. */
export const LIVE_ACTIVITY_RESTARTS = ['retire', 'due', 'sent'] as const;
export type LiveActivityRestart = typeof LIVE_ACTIVITY_RESTARTS[number];

/** A Live Activity the desktop pushes to (mobileActivityPush.ts); kept across restarts until it expires or its phone is revoked. */
export interface StoredLiveActivity {
  id: string; token: string; hidden: string[]; providerOrder?: string[]; style?: QuotaActivityStyle;
  sandbox: boolean; startToken?: string; origin?: string; phoneId: string | null; expires: number;
  restart?: LiveActivityRestart;
  notifiedEarlyResets?: EarlyResetKey[];
}

/** APNs device token for standard push notifications (early resets). */
export interface StoredMobilePushToken {
  phoneId: string | null;
  token: string;
  sandbox: boolean;
  notified?: EarlyResetKey[];
}

/** Stored using the platform's existing secrets mechanism; destination credentials stay in the main process. */
interface Secrets {
  /** Key clients such as Claude Code send to the proxy. */
  clientApiKey: string;
  /** Management key for outside tools (T3 Code's usage provider); the app itself uses the per-launch supervisor password. */
  managementKey: string;
  /** Hex key of the encrypted activity database (activityDb.ts). Losing it sets that database aside. */
  databaseKey: string;
  mobileAccess?: string;
  mobileLegacyRevoked?: boolean;
  mobilePhones?: StoredMobilePhone[];
  mobileActivities?: StoredLiveActivity[];
  mobilePushTokens?: StoredMobilePushToken[];
  mobileTailcat?: Record<string, unknown>;
  /** LAN listener certificate and key (`mobile/transport/lan.go`); its pin is in every pairing code. */
  mobileLan?: Record<string, unknown>;
  /** Bearer/session login token for the headless web UI server. */
  webAccessToken?: string;
  /** Names this Spillway to linked ones, so two addresses are never taken for two instances. */
  webInstanceId?: string;
  /** Spillways linked to this one, each with its own credential (webLinks.ts). */
  webLinks?: StoredWebLink[];
  /** The web server's local network certificate and key; its pin is saved on every Spillway linked over that network. */
  webLan?: WebLanIdentity;
  clickhouse?: ClickHouseCredentials & { endpoint: string };
  /** Linked Spillway instances with their credentials (remoteSession.ts). */
  remoteInstances?: StoredRemoteInstance[];
}

/**
 * A linked instance as saved. `linked`: the token is this app's own credential there, not the access token.
 * `instance`: that Spillway's webInstanceId.
 */
export interface StoredRemoteInstance {
  id: string;
  label: string;
  url: string;
  /** What the certificate at `url` must match, for a local network address (pinnedFetch.ts). */
  pin?: string;
  token: string;
  /** `token` is this app's own credential there, not the access token. */
  linked?: true;
  /** A credential that may be registered there, until a reply confirms it. */
  pending?: string;
  /** Where `pending` belongs, when the instance is moving there from `url`. */
  pendingUrl?: string;
  /** `pin` for `pendingUrl`. */
  pendingPin?: string;
  /** Which Spillway it is (webInstanceId), once known. */
  instance?: string;
}
const validRemoteInstance = (r: Partial<StoredRemoteInstance> | null): r is StoredRemoteInstance =>
  !!r && present(r.id) && present(r.label) && present(r.url) && present(r.token)
  && [r.pin, r.pendingPin].every((pin) => pin === undefined || WEB_PIN.test(pin));

const SECRET_BYTES = 32;
const PRIVATE_FILE_MODE = 0o600;

/** Write-then-rename so a crash mid-write never leaves a truncated file. */
export function writeFileAtomic(file: string, data: string | Buffer, options?: { mode?: number }): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  // Unlink any leftover temp file before writing with a restricted mode so secrets never touch a looser inode.
  if (options?.mode !== undefined) rmSync(tmp, { force: true });
  writeFileSync(tmp, data, options?.mode === undefined ? undefined : { mode: options.mode });
  if (options?.mode !== undefined && process.platform !== 'win32') chmodSync(tmp, options.mode);
  renameSync(tmp, file);
}

function readJson(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`[settings] unreadable ${file}, using defaults:`, err);
    return undefined;
  }
}

let current: AppSettings | null = null;
const listeners = new Set<(next: AppSettings, prev: AppSettings) => void>();

export function getSettings(): AppSettings {
  current ??= normalizeSettings(readJson(appPaths.settingsFile));
  return current;
}

export function setSettings(raw: unknown): AppSettings {
  const prev = getSettings();
  const next = normalizeSettings(raw);
  writeFileAtomic(appPaths.settingsFile, JSON.stringify(next, null, 2));
  current = next;
  for (const listener of listeners) listener(next, prev);
  return next;
}

export function onSettingsChange(listener: (next: AppSettings, prev: AppSettings) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const newSecret = () => randomBytes(SECRET_BYTES).toString('base64url');
const newDatabaseKey = () => randomBytes(SECRET_BYTES).toString('hex');
const present = (v: unknown): v is string => typeof v === 'string' && v !== '';

function validMobilePhone(phone: StoredMobilePhone | null): phone is StoredMobilePhone {
  return !!phone && present(phone.id) && Number.isSafeInteger(phone.pairedAt) && !Number.isNaN(new Date(phone.pairedAt).getTime())
    && ['tailcat', 'tailscale', 'simulator'].includes(phone.transport)
    && typeof phone.tokenHash === 'string' && /^[0-9a-f]{64}$/.test(phone.tokenHash);
}

function validWebLink(link: StoredWebLink | null): link is StoredWebLink {
  return !!link && present(link.id) && present(link.name) && Number.isSafeInteger(link.linkedAt)
    && typeof link.tokenHash === 'string' && /^[0-9a-f]{64}$/.test(link.tokenHash);
}

function validMobilePushToken(entry: StoredMobilePushToken | null): entry is StoredMobilePushToken {
  return !!entry && (entry.phoneId === null || present(entry.phoneId))
    && typeof entry.token === 'string' && /^(?:[0-9a-f]{2})+$/.test(entry.token)
    && typeof entry.sandbox === 'boolean'
    && (entry.notified === undefined || (Array.isArray(entry.notified) && entry.notified.every(isValidEarlyResetKey)));
}

function validLiveActivity(activity: StoredLiveActivity | null): activity is StoredLiveActivity {
  return !!activity && present(activity.id) && typeof activity.token === 'string' && /^(?:[0-9a-f]{2})+$/.test(activity.token)
    && Array.isArray(activity.hidden) && activity.hidden.every((v) => typeof v === 'string') && typeof activity.sandbox === 'boolean'
    && (activity.providerOrder === undefined || (Array.isArray(activity.providerOrder) && activity.providerOrder.every((v) => typeof v === 'string')))
    && (activity.style === undefined || activity.style === 'bars' || activity.style === 'bands')
    && (activity.phoneId === null || present(activity.phoneId)) && Number.isSafeInteger(activity.expires)
    && (activity.startToken === undefined || /^(?:[0-9a-f]{2})+$/.test(activity.startToken))
    && (activity.origin === undefined || (typeof activity.origin === 'string' && ACTIVITY_ORIGIN.test(activity.origin)))
    && (activity.restart === undefined || LIVE_ACTIVITY_RESTARTS.includes(activity.restart))
    && (activity.notifiedEarlyResets === undefined || (Array.isArray(activity.notifiedEarlyResets) && activity.notifiedEarlyResets.every(isValidEarlyResetKey)));
}

async function encode(value: Secrets): Promise<Buffer> {
  const json = JSON.stringify(value);
  const { secrets } = hostRuntime();
  // Uses OS keychain/DPAPI when available; otherwise keeps the file in the user profile.
  return (await secrets.isEncryptionAvailable()) ? secrets.encrypt(json) : Buffer.from(json, 'utf8');
}

/** Parses secrets JSON; null when the text isn't a secrets object (ciphertext, corruption). */
function parseSecrets(json: string): { value: Secrets; complete: boolean } | null {
  let parsed: Partial<Secrets>;
  try { parsed = JSON.parse(json) as Partial<Secrets>; } catch { return null; }
  if (typeof parsed?.clientApiKey !== 'string') return null;
  let clickhouse: Secrets['clickhouse'];
  if (parsed.clickhouse) {
    try {
      if (typeof parsed.clickhouse.endpoint !== 'string') throw new Error('Missing credential binding');
      clickhouse = { ...validateClickHouseCredentials(parsed.clickhouse), endpoint: parsed.clickhouse.endpoint };
    }
    catch { console.error('[settings] invalid ClickHouse credentials ignored'); }
  }
  return {
    value: {
      clientApiKey: parsed.clientApiKey,
      managementKey: present(parsed.managementKey) ? parsed.managementKey : newSecret(),
      databaseKey: present(parsed.databaseKey) ? parsed.databaseKey : newDatabaseKey(),
      ...(parsed.mobileTailcat && typeof parsed.mobileTailcat === 'object' ? { mobileTailcat: parsed.mobileTailcat } : {}),
      ...(parsed.mobileLan && typeof parsed.mobileLan === 'object' ? { mobileLan: parsed.mobileLan } : {}),
      ...(parsed.mobileLegacyRevoked === true ? { mobileLegacyRevoked: true } : {}),
      ...(Array.isArray(parsed.mobilePhones) ? { mobilePhones: parsed.mobilePhones.filter(validMobilePhone) } : {}),
      ...(Array.isArray(parsed.mobileActivities) ? { mobileActivities: parsed.mobileActivities.filter(validLiveActivity) } : {}),
      ...(Array.isArray(parsed.mobilePushTokens) ? { mobilePushTokens: parsed.mobilePushTokens.filter(validMobilePushToken) } : {}),
      ...(present(parsed.mobileAccess) ? { mobileAccess: parsed.mobileAccess } : {}),
      ...(present(parsed.webAccessToken) ? { webAccessToken: parsed.webAccessToken } : {}),
      ...(present(parsed.webInstanceId) ? { webInstanceId: parsed.webInstanceId } : {}),
      ...(Array.isArray(parsed.webLinks) ? { webLinks: parsed.webLinks.filter(validWebLink) } : {}),
      ...(parsed.webLan && typeof parsed.webLan === 'object' ? { webLan: parsed.webLan } : {}),
      ...(clickhouse ? { clickhouse } : {}),
      ...(Array.isArray(parsed.remoteInstances) ? { remoteInstances: parsed.remoteInstances.filter(validRemoteInstance) } : {}),
    },
    // Files from older versions lack later keys; they get them and are rewritten.
    complete: present(parsed.managementKey) && present(parsed.databaseKey),
  };
}

/** Reads an existing secrets file; throws when it can't (OS store locked or unavailable, corruption). */
async function decode(buf: Buffer): Promise<{ value: Secrets; reEncrypt: boolean }> {
  const { secrets } = hostRuntime();
  const encrypting = await secrets.isEncryptionAvailable();
  // Plain JSON was written while OS encryption was unavailable; encrypt it once it is.
  const plain = parseSecrets(buf.toString('utf8'));
  if (plain) return { value: plain.value, reEncrypt: encrypting || !plain.complete };
  if (!encrypting) throw new Error('OS encryption is unavailable');
  const r = await secrets.decrypt(buf);
  const decrypted = parseSecrets(r.result);
  if (!decrypted) throw new Error('decrypted secrets are malformed');
  return { value: decrypted.value, reEncrypt: r.shouldReEncrypt || !decrypted.complete };
}

/** What to do with a secrets file that can't be read: try again, set it aside and start new keys, or give up. */
export type SecretsRecovery = (error: unknown) => Promise<'retry' | 'reset' | 'quit'>;

let secrets: Secrets | null = null;

/**
 * Reads or creates the secrets file. Call once after app ready, before getSecrets().
 * An existing unreadable file is never replaced silently: `recover` decides; without it, or on quit, this throws.
 */
export async function loadSecrets(recover?: SecretsRecovery): Promise<Secrets> {
  const file = appPaths.secretsFile;
  let decoded: { value: Secrets; reEncrypt: boolean } | null = null;
  while (existsSync(file)) {
    try {
      decoded = await decode(readFileSync(file));
      break;
    } catch (err) {
      console.error('[settings] secrets unreadable:', err);
      const choice = recover ? await recover(err) : 'quit';
      if (choice === 'quit') throw err;
      if (choice === 'retry') continue;
      const aside = `${file}.unreadable-${Date.now()}`;
      renameSync(file, aside);
      console.error(`[settings] secrets reset; old file kept at ${aside}`);
    }
  }
  secrets = decoded?.value ?? { clientApiKey: newSecret(), managementKey: newSecret(), databaseKey: newDatabaseKey() };
  // Rewrite when new, stored as plain text, or encrypted under a rotated key.
  if (!decoded || decoded.reEncrypt) writeFileAtomic(file, await encode(secrets), { mode: PRIVATE_FILE_MODE });
  else if (process.platform !== 'win32') chmodSync(file, PRIVATE_FILE_MODE);
  return secrets;
}

/** Reads the daemon's current token without making any changes to its profile. */
export async function readWebAccessToken(): Promise<string | undefined> {
  const { value } = await decode(readFileSync(appPaths.secretsFile));
  return value.webAccessToken;
}

export function getSecrets(): Secrets {
  if (!secrets) throw new Error('Secrets not loaded; call loadSecrets() after app ready');
  return secrets;
}

let secretWrites = Promise.resolve();
function mutateSecrets(change: (value: Secrets) => Secrets): Promise<void> {
  const operation = secretWrites.then(async () => {
    const next = change(getSecrets());
    writeFileAtomic(appPaths.secretsFile, await encode(next), { mode: PRIVATE_FILE_MODE });
    secrets = next;
  });
  secretWrites = operation.catch(() => { /* The caller receives the failure; later writes may still succeed. */ });
  return operation;
}
export async function regenerateClientApiKey(): Promise<string> {
  const key = newSecret();
  await mutateSecrets((value) => ({ ...value, clientApiKey: key }));
  return key;
}
export function setClickHouseCredentials(raw: ClickHouseCredentials | null, endpoint = ''): Promise<void> {
  const credentials = raw === null ? undefined : { ...validateClickHouseCredentials(raw), endpoint };
  return mutateSecrets((value) => ({ ...value, clickhouse: credentials }));
}

export function setRemoteInstances(remoteInstances: StoredRemoteInstance[]): Promise<void> {
  return mutateSecrets((value) => ({ ...value, remoteInstances }));
}

export function setMobileAccess(mobileAccess: string | undefined): Promise<void> {
  return mutateSecrets((value) => {
    if (!mobileAccess) return { ...value, mobileAccess, mobileTailcat: undefined, mobileLan: undefined, mobilePhones: undefined, mobileActivities: undefined, mobilePushTokens: undefined, mobileLegacyRevoked: undefined };
    return { ...value, mobileAccess, mobileLegacyRevoked: value.mobileAccess ? value.mobileLegacyRevoked : true };
  });
}

export function saveMobilePhone(epoch: string, phone: StoredMobilePhone): Promise<void> {
  return mutateSecrets((value) => {
    if (value.mobileAccess !== epoch) throw new Error('Mobile access changed.');
    return { ...value, mobilePhones: [...(value.mobilePhones ?? []), phone] };
  });
}

export function revokeMobilePhone(id: string | null): Promise<void> {
  return mutateSecrets((value) => id === null
    ? {
      ...value, mobileLegacyRevoked: true,
      mobileActivities: value.mobileActivities?.filter((a) => a.phoneId !== null),
      mobilePushTokens: value.mobilePushTokens?.filter((t) => t.phoneId !== null),
    }
    : {
      ...value, mobilePhones: value.mobilePhones?.filter((phone) => phone.id !== id),
      mobileActivities: value.mobileActivities?.filter((a) => a.phoneId !== id),
      mobilePushTokens: value.mobilePushTokens?.filter((t) => t.phoneId !== id),
    });
}

export function setMobileActivities(mobileActivities: StoredLiveActivity[]): Promise<void> {
  return mutateSecrets((value) => ({ ...value, mobileActivities: value.mobileAccess ? mobileActivities : undefined }));
}

export function setMobilePushTokens(mobilePushTokens: StoredMobilePushToken[]): Promise<void> {
  return mutateSecrets((value) => ({ ...value, mobilePushTokens: value.mobileAccess ? mobilePushTokens : undefined }));
}

export function setMobileTailcat(mobileTailcat: Record<string, unknown>): Promise<void> {
  return mutateSecrets((value) => ({ ...value, mobileTailcat }));
}

export function setMobileLan(mobileLan: Record<string, unknown>): Promise<void> {
  return mutateSecrets((value) => ({ ...value, mobileLan }));
}

export function setWebLan(webLan: WebLanIdentity): Promise<void> {
  return mutateSecrets((value) => ({ ...value, webLan }));
}

const webAccessListeners = new Set<() => void>();
/** Runs after the access token or the Spillways linked to this one change. */
export function onWebAccessChange(listener: () => void): void { webAccessListeners.add(listener); }
async function mutateWebAccess(change: Parameters<typeof mutateSecrets>[0]): Promise<void> {
  await mutateSecrets(change);
  for (const listener of webAccessListeners) listener();
}

export function saveWebLink(link: StoredWebLink): Promise<void> {
  return mutateWebAccess((value) => ({ ...value, webLinks: [...(value.webLinks ?? []).filter((saved) => saved.id !== link.id), link] }));
}

export function removeWebLink(id: string): Promise<void> {
  return mutateWebAccess((value) => ({ ...value, webLinks: value.webLinks?.filter((link) => link.id !== id) }));
}

/** The access token, and the instance id made with it. */
export async function ensureWebAccessToken(): Promise<string> {
  const { webAccessToken, webInstanceId } = getSecrets();
  if (webAccessToken && webInstanceId) return webAccessToken;
  const token = newSecret();
  await mutateSecrets((value) => ({ ...value, webAccessToken: value.webAccessToken ?? token, webInstanceId: value.webInstanceId ?? randomUUID() }));
  return getSecrets().webAccessToken!;
}

/** Linked Spillways keep working: they hold their own credentials. */
export async function rotateWebAccessToken(): Promise<string> {
  const token = newSecret();
  await mutateWebAccess((value) => ({ ...value, webAccessToken: token }));
  return token;
}
