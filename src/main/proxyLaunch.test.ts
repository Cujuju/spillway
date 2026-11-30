import { createServer, type Server } from 'node:net';
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { normalizeSettings } from '@shared/settings';

const configFile = '/test/config.yaml';
const overlayFile = '/test/config.user.yaml';
const readFileSync = vi.fn();
const writeFileAtomic = vi.fn<(file: string, data: string) => void>();
vi.mock('node:fs', async (original) => ({
  ...await original<typeof import('node:fs')>(),
  mkdirSync: vi.fn(), readFileSync, existsSync: () => true,
}));
vi.mock('./paths', () => ({
  appPaths: { proxyConfigFile: configFile, proxyUserConfigFile: overlayFile }, USER_CONFIG_NAME: 'config.user.yaml',
}));
vi.mock('./proxyIdentity', () => ({ proxyIdentity: () => ({ clientApiKeys: [], managementSecret: '', authDir: '/test/\uFFFD' }) }));
vi.mock('./settingsStore', () => ({ getSettings: () => normalizeSettings({}), writeFileAtomic }));

const { captureJournalKey, newSupervisorPassword, portInUse, writeProxyConfig } = await import('./proxyLaunch');

it('writes only changed config bytes and still returns an invalid overlay error', () => {
  let active: Buffer | undefined;
  readFileSync.mockImplementation((file: string) => {
    if (file === overlayFile) return '- not a mapping';
    if (active) return active;
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  });
  writeFileAtomic.mockImplementation((_file, data) => { active = Buffer.from(data); });

  const error = writeProxyConfig();
  expect(error).toBe('config.user.yaml must be a mapping of keys');
  expect(writeFileAtomic).toHaveBeenCalledExactlyOnceWith(configFile, expect.anything());
  expect(writeProxyConfig()).toBe(error);
  expect(writeFileAtomic).toHaveBeenCalledOnce();

  // The invalid byte decodes as the same replacement character.
  const bytes = active!;
  const replacement = Buffer.from('\uFFFD');
  const offset = bytes.indexOf(replacement);
  expect(offset).toBeGreaterThanOrEqual(0);
  active = Buffer.concat([bytes.subarray(0, offset), Buffer.from([0xff]), bytes.subarray(offset + replacement.length)]);
  expect(writeProxyConfig()).toBe(error);
  expect(writeFileAtomic).toHaveBeenCalledTimes(2);
  expect(active).toEqual(bytes);

  readFileSync.mockImplementationOnce(() => '- not a mapping')
    .mockImplementationOnce(() => { throw Object.assign(new Error('unreadable'), { code: 'EACCES' }); });
  expect(writeProxyConfig()).toBe(error);
  expect(writeFileAtomic).toHaveBeenCalledTimes(3);
});

/** Proxy minimum (handler.go MinSupervisorPasswordLength). */
const PROXY_MIN_PASSWORD_LENGTH = 32;

const listen = (host: string) =>
  new Promise<Server>((resolve) => {
    const server = createServer();
    server.listen({ port: 0, host }, () => resolve(server));
  });
const portOf = (s: Server) => (s.address() as { port: number }).port;
const close = (s: Server) => new Promise<void>((r) => s.close(() => r()));

describe('portInUse', () => {
  it('detects a loopback listener and a wildcard listener', async () => {
    for (const host of ['127.0.0.1', '0.0.0.0']) {
      const server = await listen(host);
      const port = portOf(server);
      expect(await portInUse(port, false)).toBe(true);
      await close(server);
      expect(await portInUse(port, false)).toBe(false);
    }
  });
});

describe('newSupervisorPassword', () => {
  it('meets the proxy minimum and differs per launch', () => {
    const a = newSupervisorPassword();
    expect(a.length).toBeGreaterThanOrEqual(PROXY_MIN_PASSWORD_LENGTH);
    expect(newSupervisorPassword()).not.toBe(a);
  });
});
it('derives a stable journal key with a separate encryption context', () => {
  const databaseKey = randomBytes(32).toString('hex'), key = captureJournalKey(databaseKey);
  expect(key).toMatch(/^[0-9a-f]{64}$/); expect(key).not.toBe(databaseKey);
  expect(captureJournalKey(databaseKey)).toBe(key); expect(captureJournalKey(randomBytes(32).toString('hex'))).not.toBe(key);
});
