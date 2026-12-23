import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-secrets-'));
const secretsFile = path.join(dir, 'secrets.bin');
const settingsFile = path.join(dir, 'settings.json');
const webLoginCodesDir = path.join(dir, 'login-codes');

import { DEFAULT_SETTINGS } from '@shared/settings';
import type { Handlers } from './ipcHandlers';
import { createNodeRuntime } from './nodeRuntime';
import { setHostRuntime } from './runtime';
import { webAddresses } from './webAddresses';
import type { WebServer } from './webServer';

// Without OS encryption the file is plain JSON, which lets the test read it. `encrypting` stands in for Keychain, DPAPI or a keyring.
const storage = { encrypting: false, failedDecrypts: 0 };
const CIPHER = 'cipher:';
setHostRuntime({
  ...createNodeRuntime(),
  secrets: {
    isEncryptionAvailable: async () => storage.encrypting,
    encrypt: async (text: string) => Buffer.from(CIPHER + text),
    async decrypt(buf: Buffer) {
      if (storage.failedDecrypts > 0) { storage.failedDecrypts--; throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.'); }
      return { result: buf.toString().slice(CIPHER.length), shouldReEncrypt: false };
    },
  },
});
vi.mock('./paths', () => ({ appPaths: { secretsFile, settingsFile, webLoginCodesDir } }));
vi.mock('./webAddresses', () => ({ webAddresses: vi.fn() }));

const { getSettings, setSettings, loadSecrets, setClickHouseCredentials, getSecrets, regenerateClientApiKey, ensureWebAccessToken, rotateWebAccessToken, saveWebLink, removeWebLink, onWebAccessChange, setRemoteInstances } = await import('./settingsStore');

const clearDir = () => { for (const name of readdirSync(dir)) rmSync(path.join(dir, name), { recursive: true, force: true }); };
beforeEach(clearDir);
afterEach(() => { clearDir(); storage.encrypting = false; storage.failedDecrypts = 0; });
afterAll(() => { setHostRuntime(null); rmSync(dir, { recursive: true, force: true }); });

it('keeps the saved theme in memory when writing a new selection fails', () => {
  const saved = setSettings({ general: { theme: 'dark' } });
  const blocked = `${settingsFile}.tmp`;
  mkdirSync(blocked);
  try {
    expect(() => setSettings({ general: { theme: 'light' } })).toThrow();
    expect(getSettings()).toBe(saved);
  } finally {
    rmdirSync(blocked);
  }
});

describe('secrets', () => {
  it.skipIf(process.platform === 'win32')('keeps secrets private on creation, reload, and mutation', async () => {
    const privateMode = 0o600;
    const permissionBits = 0o777;
    const mode = () => statSync(secretsFile).mode & permissionBits;
    await loadSecrets();
    expect(mode()).toBe(privateMode);
    chmodSync(secretsFile, 0o644);
    await loadSecrets();
    expect(mode()).toBe(privateMode);
    await regenerateClientApiKey();
    expect(mode()).toBe(privateMode);
  });

  it('preserves main-only destination credentials across reload and concurrent key changes', async () => {
    const initial = await loadSecrets();
    await Promise.all([setClickHouseCredentials({ username: 'export-user', password: 'export-secret' }), regenerateClientApiKey()]);
    expect(getSecrets().managementKey).toBe(initial.managementKey);
    expect((await loadSecrets()).clickhouse).toEqual({ username: 'export-user', password: 'export-secret', endpoint: '' });
    await setClickHouseCredentials(null); expect((await loadSecrets()).clickhouse).toBeUndefined();
  });
  it('keeps the management key across launches, so a tool given it once keeps working', async () => {
    const first = await loadSecrets();
    expect(first.managementKey).not.toBe('');
    expect(first.managementKey).not.toBe(first.clientApiKey);
    expect(await loadSecrets()).toEqual(first);
  });

  it('adds management and database keys to a file from before they existed, and keeps the client key', async () => {
    writeFileSync(secretsFile, JSON.stringify({ clientApiKey: 'old-client' }));
    const loaded = await loadSecrets();
    expect(loaded.clientApiKey).toBe('old-client');
    expect(loaded.databaseKey).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(readFileSync(secretsFile, 'utf8'))).toEqual(loaded);
  });

  it('creates, preserves, and rotates the web access token across reloads', async () => {
    await loadSecrets();
    const first = await ensureWebAccessToken();
    expect(first).not.toBe('');
    expect(await ensureWebAccessToken()).toBe(first);
    expect((await loadSecrets()).webAccessToken).toBe(first);

    const { webAccessHandlers } = await import('./webAccessHandlers');
    let discovered!: () => void;
    vi.mocked(webAddresses).mockReturnValue(new Promise((resolve) => { discovered = () => resolve([]); }));
    const { webAccess } = webAccessHandlers({ server: () => ({}) as WebServer, addresses: () => webAddresses({ host: 'localhost', port: 0 }) });
    const reading = webAccess();
    const rotated = await rotateWebAccessToken();
    discovered();
    await expect(reading).resolves.toMatchObject({ token: first });
    await expect(webAccess()).resolves.toMatchObject({ token: rotated });
    expect(rotated).not.toBe(first);
    expect((await loadSecrets()).webAccessToken).toBe(rotated);
  });

  it('spends an invite that a rotation overtakes', async () => {
    await loadSecrets();
    await ensureWebAccessToken();
    const { webAccessHandlers } = await import('./webAccessHandlers');
    const { redeemLoginCode } = await import('./webLoginCodes');
    let discovered!: () => void;
    const addresses = vi.fn(async () => []).mockReturnValueOnce(new Promise<never[]>((resolve) => { discovered = () => resolve([]); }));
    const { webInvite, rotateWebToken } = webAccessHandlers({ server: () => ({ revokeTokenAccess: () => undefined }) as unknown as WebServer, addresses });
    const inviting = webInvite();
    await rotateWebToken();
    discovered();
    expect(redeemLoginCode(webLoginCodesDir, (await inviting)!.code, 'sign-in')).toBe(false);
    expect(redeemLoginCode(webLoginCodesDir, (await webInvite())!.code, 'sign-in')).toBe(true);
  });

  it('keeps web access and the proxy program from remote settings changes', async () => {
    const { remoteHandlers } = await import('./webAccessHandlers');
    const saved = { ...DEFAULT_SETTINGS, webAccess: { enabled: true, lan: true, discover: true }, proxy: { ...DEFAULT_SETTINGS.proxy, executablePath: 'C:/local.exe' } };
    const next = { ...DEFAULT_SETTINGS, proxy: { ...DEFAULT_SETTINGS.proxy, port: 9000, executablePath: '//elsewhere/other.exe' } };
    const current = setSettings(saved);
    const received = vi.fn();
    void remoteHandlers({ setSettings: received } as unknown as Handlers).setSettings(next);
    expect(received).toHaveBeenCalledExactlyOnceWith({ ...next, webAccess: current.webAccess, proxy: { ...next.proxy, executablePath: 'C:/local.exe' } });
  });

  it('reports token and link changes once they are saved', async () => {
    await loadSecrets();
    const seen: unknown[] = [];
    onWebAccessChange(() => seen.push([getSecrets().webAccessToken, getSecrets().webLinks?.length ?? 0]));
    await saveWebLink({ id: 'desk', name: 'Desk', linkedAt: 1, tokenHash: 'a'.repeat(64) });
    const token = await rotateWebAccessToken();
    await removeWebLink('desk');
    expect(seen).toEqual([[undefined, 1], [token, 1], [token, 0]]);
  });

  it('keeps linked Spillways through a token rotation and reload', async () => {
    const link = { id: 'desk', name: 'Desk', linkedAt: 1, tokenHash: 'a'.repeat(64) };
    await loadSecrets();
    await saveWebLink(link);
    await saveWebLink({ ...link, name: 'Renamed' });
    await rotateWebAccessToken();
    expect((await loadSecrets()).webLinks).toEqual([{ ...link, name: 'Renamed' }]);
    await removeWebLink('desk');
    expect((await loadSecrets()).webLinks).toEqual([]);
  });
});

describe('linked remote instances', () => {
  const linked = { id: 'debian', label: 'Debian', url: 'https://debian.tailnet.ts.net', token: 'remote-web-token' };

  it('keeps instances and their tokens only in the encrypted secrets file, across reloads', async () => {
    storage.encrypting = true;
    await loadSecrets();
    setSettings({ general: { theme: 'dark' } });
    const remote = { ...linked, pending: 'pending-remote-token' };
    await setRemoteInstances([remote]);
    expect(readFileSync(secretsFile, 'utf8').startsWith(CIPHER)).toBe(true);
    expect(readFileSync(settingsFile, 'utf8')).not.toContain(linked.token);
    expect((await loadSecrets()).remoteInstances).toEqual([remote]);
  });

  it('drops malformed entries and keeps the rest', async () => {
    writeFileSync(secretsFile, JSON.stringify({ clientApiKey: 'k', remoteInstances: [linked, { id: 'no-token', label: 'x', url: 'http://h' }, null] }));
    expect((await loadSecrets()).remoteInstances).toEqual([linked]);
  });
});

describe('an existing secrets file the OS store cannot decrypt', () => {
  async function encryptedFile() {
    storage.encrypting = true;
    const keys = await loadSecrets();
    return { keys, bytes: readFileSync(secretsFile) };
  }

  it('keeps the keys and the file when the store recovers on retry', async () => {
    const { keys, bytes } = await encryptedFile();
    storage.failedDecrypts = 1;
    const recover = vi.fn(async () => 'retry' as const);
    expect(await loadSecrets(recover)).toEqual(keys);
    expect(recover).toHaveBeenCalledOnce();
    expect(readFileSync(secretsFile)).toEqual(bytes);
  });

  it('fails without replacing anything when nothing decides, or the user quits', async () => {
    const { bytes } = await encryptedFile();
    storage.failedDecrypts = 2;
    await expect(loadSecrets()).rejects.toThrow(/decrypting/);
    await expect(loadSecrets(async () => 'quit')).rejects.toThrow(/decrypting/);
    expect(readFileSync(secretsFile)).toEqual(bytes);
    expect(readdirSync(dir)).toEqual(['secrets.bin']);
  });

  it('makes new keys only on an explicit reset, keeping the old file aside', async () => {
    const { keys, bytes } = await encryptedFile();
    storage.failedDecrypts = 1;
    const reset = await loadSecrets(async () => 'reset');
    expect(reset.databaseKey).not.toBe(keys.databaseKey);
    const aside = readdirSync(dir).find((name) => name.startsWith('secrets.bin.unreadable-'));
    expect(aside && readFileSync(path.join(dir, aside))).toEqual(bytes);
  });

  it('reads plain-text keys saved while encryption was unavailable, then encrypts them', async () => {
    const plain = await loadSecrets();
    storage.encrypting = true;
    const recover = vi.fn(async () => 'reset' as const);
    expect(await loadSecrets(recover)).toEqual(plain);
    expect(recover).not.toHaveBeenCalled();
    expect(readFileSync(secretsFile, 'utf8').startsWith(CIPHER)).toBe(true);
  });
});
