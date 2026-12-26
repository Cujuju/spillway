import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_UPDATE_INSTALL_MINUTE, type UpdateInstallMode } from '@shared/settingsSchema';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHeadlessUpdater, detectManagedLayout, headlessManifestName, headlessTarballName,
  signHeadlessManifest, validateTarEntries, verifyHeadlessManifest,
} from './headlessUpdater';

const tempDirs: string[] = [];
const BUNDLE = 'spillway-headless-linux-x64';
const ENTRY_POINT = 'out/headless/index.js';
const LAUNCHER = 'bin/spillway-headless';
const EXECUTABLE_MODE = 0o755;
const NON_EXECUTABLE_MODE = 0o644;
const OWNER_NON_EXECUTABLE_MODE = 0o655;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function createSymlink(target: string, linkPath: string): void {
  if (process.platform === 'win32') {
    try {
      symlinkSync(target, linkPath, 'dir');
    } catch {
      symlinkSync(path.resolve(path.dirname(linkPath), target), linkPath, 'junction');
    }
  } else {
    symlinkSync(target, linkPath);
  }
}

function createTarGz(files: Record<string, string>, archivePath: string, addEntries?: (stage: string) => void): string {
  const stage = makeTempDir('spillway-tar-src-');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(stage, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
    if (rel === `${BUNDLE}/${LAUNCHER}`) chmodSync(full, EXECUTABLE_MODE);
  }
  addEntries?.(stage);
  const topEntries = Object.keys(files).map((k) => k.split('/')[0]!).filter((v, i, a) => a.indexOf(v) === i);
  execFileSync('tar', ['-czf', archivePath, '-C', stage, ...topEntries]);
  return createHash('sha256').update(readFileSync(archivePath)).digest('hex');
}

function mockResponse(body: string | Uint8Array, status = 200): Response {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  return new Response(new Uint8Array(bytes), {
    status,
    headers: { 'content-length': String(bytes.byteLength) },
  });
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('headless manifest signing', () => {
  it('verifies valid Ed25519 signatures and rejects any tampering or wrong key', () => {
    const { privatePem, publicPem } = makeKeyPair();
    const other = makeKeyPair();
    const sha256 = 'a'.repeat(64);
    const signed = signHeadlessManifest(
      { version: '1.2.3', tag: 'v1.2.3', asset: headlessTarballName('x64'), sha256 },
      privatePem,
    );

    expect(verifyHeadlessManifest(signed, publicPem)).toBe(true);
    expect(verifyHeadlessManifest({ ...signed, version: '1.2.4' }, publicPem)).toBe(false);
    expect(verifyHeadlessManifest({ ...signed, asset: 'other.tar.gz' }, publicPem)).toBe(false);
    expect(verifyHeadlessManifest({ ...signed, sha256: 'b'.repeat(64) }, publicPem)).toBe(false);
    expect(verifyHeadlessManifest({ ...signed, signature: Buffer.from('bad').toString('base64') }, publicPem)).toBe(false);
    expect(verifyHeadlessManifest(signed, other.publicPem)).toBe(false);
    expect(verifyHeadlessManifest(signed, '')).toBe(false);
  });

  it('rejects unsafe tar entry paths', () => {
    expect(() => validateTarEntries([])).toThrow(/empty/i);
    expect(() => validateTarEntries(['../escape.txt'])).toThrow(/traversal/i);
    expect(() => validateTarEntries(['a/../../escape.txt'])).toThrow(/traversal/i);
    expect(() => validateTarEntries(['/etc/passwd'])).toThrow(/absolute/i);
    expect(() => validateTarEntries(['C:/Windows/win.ini'])).toThrow(/absolute/i);
    expect(() => validateTarEntries(['foo\\bar'])).toThrow(/unsafe/i);
    expect(() => validateTarEntries(['spillway-headless-linux-x64/out/headless/index.js'])).not.toThrow();
  });
});

describe('detectManagedLayout', () => {
  it('rejects non-managed checkouts and detects releases/<ver> + current symlink', () => {
    const checkout = makeTempDir('spillway-checkout-');
    expect(detectManagedLayout(checkout)).toBeNull();

    const installRoot = makeTempDir('spillway-managed-');
    const oldRelease = path.join(installRoot, 'releases', 'v1.0.0');
    mkdirSync(oldRelease, { recursive: true });
    const currentLink = path.join(installRoot, 'current');
    createSymlink(path.join('releases', 'v1.0.0'), currentLink);

    const fromRelease = detectManagedLayout(oldRelease);
    expect(fromRelease).not.toBeNull();
    expect(fromRelease?.installRoot).toBe(realpathSync(installRoot));
    expect(fromRelease?.currentLink).toBe(path.join(realpathSync(installRoot), 'current'));

    const fromCurrent = detectManagedLayout(currentLink);
    expect(fromCurrent?.currentReleaseDir).toBe(realpathSync(oldRelease));
  });
});

function managedUpdater(
  autoInstall: UpdateInstallMode = 'off',
  files: Record<string, string> = { [`${BUNDLE}/${ENTRY_POINT}`]: 'console.log("v1.2.0");\n', [`${BUNDLE}/${LAUNCHER}`]: '#!/usr/bin/env bash\n' },
  addEntries?: (stage: string) => void,
) {
  const { privatePem, publicPem } = makeKeyPair();
  const installRoot = makeTempDir('spillway-install-');
  const oldRelease = path.join(installRoot, 'releases', 'v1.0.0');
  mkdirSync(oldRelease, { recursive: true });
  const currentLink = path.join(installRoot, 'current');
  createSymlink(path.join('releases', 'v1.0.0'), currentLink);

  const updatesDir = makeTempDir('spillway-updates-');
  const archiveDir = makeTempDir('spillway-archive-');
  const assetName = headlessTarballName('x64');
  const manifestName = headlessManifestName('x64');
  const tarballPath = path.join(archiveDir, assetName);
  const sha256 = createTarGz(files, tarballPath, addEntries);
  const manifest = signHeadlessManifest({ version: '1.2.0', tag: 'v1.2.0', asset: assetName, sha256 }, privatePem);
  const tarballBytes = readFileSync(tarballPath);

  const fetchMock = vi.fn(async (url: string) => {
    if (url.endsWith('/releases/latest')) {
      return mockResponse(JSON.stringify({
        tag_name: 'v1.2.0',
        draft: false,
        prerelease: false,
        assets: [
          { name: manifestName, browser_download_url: `https://example.invalid/${manifestName}` },
          { name: assetName, browser_download_url: `https://example.invalid/${assetName}` },
        ],
      }));
    }
    if (url.endsWith(`/${manifestName}`)) return mockResponse(JSON.stringify(manifest));
    if (url.endsWith(`/${assetName}`)) return mockResponse(tarballBytes);
    return mockResponse('not found', 404);
  });

  const onInstallRestart = vi.fn();
  const settings = { autoInstall, installMinute: DEFAULT_UPDATE_INSTALL_MINUTE };
  const updater = createHeadlessUpdater({
    publicKey: publicPem,
    channel: () => 'stable',
    currentVersion: () => '1.0.0',
    updatesDir,
    appRoot: oldRelease,
    arch: 'x64',
    fetch: fetchMock,
    installSettings: () => settings,
    onInstallRestart,
  });
  const newRelease = path.join(installRoot, 'releases', 'v1.2.0');
  return { updater, settings, currentLink, oldRelease, newRelease, onInstallRestart };
}

describe('createHeadlessUpdater', () => {
  it('leaves updates available in off mode and supports manual download and install', async () => {
    const { updater, newRelease, currentLink, onInstallRestart } = managedUpdater();
    await updater.check();
    expect(updater.status()).toEqual({ state: 'available', version: '1.2.0', nightly: false });

    await updater.download();
    expect(updater.status()).toEqual({ state: 'ready', version: '1.2.0', nightly: false });

    await updater.quitAndInstall();
    expect(readFileSync(path.join(newRelease, ENTRY_POINT), 'utf8')).toContain('v1.2.0');
    expect(realpathSync(currentLink)).toBe(realpathSync(newRelease));
    expect(onInstallRestart).toHaveBeenCalledTimes(1);
  });

  it('installs immediately when the download is ready in now mode', async () => {
    const { updater, newRelease, currentLink, onInstallRestart } = managedUpdater('now');
    await updater.check();
    expect(updater.status()).toEqual({ state: 'installing', from: '1.0.0', version: '1.2.0', nightly: false });
    expect(realpathSync(currentLink)).toBe(realpathSync(newRelease));
    expect(onInstallRestart).toHaveBeenCalledTimes(1);
  });

  it('installs at the configured local minute in scheduled mode', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date(2026, 10, 6, 2, 59, 59));
    const { updater, newRelease, currentLink, oldRelease, onInstallRestart } = managedUpdater('scheduled');
    await updater.check();
    await vi.advanceTimersByTimeAsync(999);
    expect(updater.status().state).toBe('ready');
    expect(realpathSync(currentLink)).toBe(realpathSync(oldRelease));
    expect(onInstallRestart).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(await updater.prepareShutdown(false)).toBe(true);
    expect(realpathSync(currentLink)).toBe(realpathSync(newRelease));
    expect(onInstallRestart).toHaveBeenCalledOnce();
  });

  it('cancels the scheduled install when auto-install is turned off', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date(2026, 10, 6, 2, 59, 59));
    const { updater, settings, onInstallRestart } = managedUpdater('scheduled');
    await updater.check();
    settings.autoInstall = 'off';
    await updater.syncAutoInstall();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(onInstallRestart).not.toHaveBeenCalled();
  });

  it.each(['restart', 'off'] as const)('prepares handoff on a signal only in restart mode (%s)', async (mode) => {
    const { updater, newRelease, currentLink, oldRelease, onInstallRestart } = managedUpdater(mode);
    await updater.check();
    if (mode === 'off') await updater.download();
    expect(updater.status().state).toBe('ready');
    expect(realpathSync(currentLink)).toBe(realpathSync(oldRelease));

    expect(await updater.prepareShutdown(true)).toBe(mode === 'restart');
    expect(updater.status().state).toBe(mode === 'restart' ? 'installing' : 'ready');
    expect(realpathSync(currentLink)).toBe(realpathSync(mode === 'restart' ? newRelease : oldRelease));
    expect(onInstallRestart).not.toHaveBeenCalled();
  });

  it.each(['now', 'restart', 'off'] as const)('reports a failed install as installing, then error (%s)', async (mode) => {
    const { updater } = managedUpdater(mode, { [`${BUNDLE}/${LAUNCHER}`]: 'ok' });
    const states: string[] = [];
    updater.on('status', (s) => states.push(s.state));
    await updater.check();
    if (mode === 'restart') await expect(updater.prepareShutdown(true)).rejects.toThrow('missing required file');
    if (mode === 'off') {
      await updater.download();
      await expect(updater.quitAndInstall()).rejects.toThrow('missing required file');
    }
    expect(states.slice(-3)).toEqual(['ready', 'installing', 'error']);
    expect(updater.status()).toMatchObject({ message: expect.stringContaining('missing required file') });
  });

  it.each(['symlink', 'hardlink'] as const)('rejects an archive containing a %s', async (type) => {
    const files = { [`${BUNDLE}/${ENTRY_POINT}`]: 'entry', [`${BUNDLE}/${LAUNCHER}`]: 'launcher' };
    const { updater, currentLink, oldRelease, onInstallRestart } = managedUpdater('off', files, (stage) => {
      const target = path.join(stage, BUNDLE, LAUNCHER);
      const link = path.join(stage, BUNDLE, 'bin', 'link');
      if (type === 'symlink') symlinkSync('spillway-headless', link, 'file');
      else linkSync(target, link);
    });
    await updater.check();
    await updater.download();
    await expect(updater.quitAndInstall()).rejects.toThrow(/unsupported tar entry type/i);
    expect(realpathSync(currentLink)).toBe(realpathSync(oldRelease));
    expect(onInstallRestart).not.toHaveBeenCalled();
  });

  it.each([ENTRY_POINT, LAUNCHER])('rejects an archive missing %s', async (missing) => {
    const present = missing === ENTRY_POINT ? LAUNCHER : ENTRY_POINT;
    const { updater, currentLink, oldRelease } = managedUpdater('off', { [`${BUNDLE}/${present}`]: 'ok' });
    await updater.check();
    await updater.download();
    await expect(updater.quitAndInstall()).rejects.toThrow(`missing required file: ${missing}`);
    expect(realpathSync(currentLink)).toBe(realpathSync(oldRelease));
  });

  it.skipIf(process.platform === 'win32').each([NON_EXECUTABLE_MODE, OWNER_NON_EXECUTABLE_MODE])(
    'rejects an archive with a non-executable launcher (mode %o)',
    async (mode) => {
      const { updater, currentLink, oldRelease, newRelease, onInstallRestart } = managedUpdater('off', undefined, (stage) => {
        chmodSync(path.join(stage, BUNDLE, LAUNCHER), mode);
      });
      await updater.check();
      await updater.download();
      await expect(updater.quitAndInstall()).rejects.toThrow(`launcher is not executable: ${LAUNCHER}`);
      expect(realpathSync(currentLink)).toBe(realpathSync(oldRelease));
      expect(existsSync(newRelease)).toBe(false);
      expect(onInstallRestart).not.toHaveBeenCalled();
    },
  );

  it('deletes old releases after an update, and nothing else', async () => {
    const { updater, oldRelease, newRelease, currentLink } = managedUpdater();
    const releases = path.dirname(oldRelease);
    const outside = makeTempDir('spillway-outside-');
    writeFileSync(path.join(outside, 'keep'), 'data');
    for (const name of ['v0.7.0', 'v0.8.0', 'v0.9.0', 'v0.9.0-backup', 'notes', '.staging-0.9.0-abcd']) {
      mkdirSync(path.join(releases, name));
      writeFileSync(path.join(releases, name, 'file'), 'data');
    }
    createSymlink(outside, path.join(releases, 'v0.1.0'));
    createSymlink(outside, path.join(releases, 'v0.8.0', 'link'));
    writeFileSync(path.join(releases, 'v0.2.0'), 'a file');

    await updater.check();
    await updater.download();
    await updater.quitAndInstall();
    expect(readdirSync(releases).sort()).toEqual(['.staging-0.9.0-abcd', 'notes', 'v0.1.0', 'v0.2.0', 'v0.9.0-backup', 'v1.0.0', 'v1.2.0']);
    expect(readdirSync(outside)).toEqual(['keep']);
    expect(realpathSync(currentLink)).toBe(realpathSync(newRelease));
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('still updates when an old release cannot be deleted', async () => {
    const { updater, oldRelease, onInstallRestart } = managedUpdater();
    const locked = path.join(path.dirname(oldRelease), 'v0.9.0');
    mkdirSync(locked);
    writeFileSync(path.join(locked, 'file'), 'data');
    chmodSync(locked, 0o500);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await updater.check();
      await updater.download();
      await updater.quitAndInstall();
      expect(onInstallRestart).toHaveBeenCalledOnce();
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('could not delete old release'), expect.anything());
    } finally {
      logged.mockRestore();
      chmodSync(locked, 0o700);
    }
  });

  it('rejects quitAndInstall when not running in a managed release layout', async () => {
    const { privatePem, publicPem } = makeKeyPair();
    const checkout = makeTempDir('spillway-dev-');
    const updatesDir = makeTempDir('spillway-updates-');
    const archiveDir = makeTempDir('spillway-archive-');
    const assetName = headlessTarballName('x64');
    const manifestName = headlessManifestName('x64');
    const tarballPath = path.join(archiveDir, assetName);
    const sha256 = createTarGz({ 'spillway-headless-linux-x64/index.js': 'ok' }, tarballPath);
    const manifest = signHeadlessManifest({ version: '1.2.0', tag: 'v1.2.0', asset: assetName, sha256 }, privatePem);

    const updater = createHeadlessUpdater({
      publicKey: publicPem,
      channel: () => 'stable',
      currentVersion: () => '1.0.0',
      updatesDir,
      appRoot: checkout,
      arch: 'x64',
      fetch: async (url) => {
        if (url.endsWith('/releases/latest')) {
          return mockResponse(JSON.stringify({
            tag_name: 'v1.2.0',
            draft: false,
            prerelease: false,
            assets: [
              { name: manifestName, browser_download_url: `https://example.invalid/${manifestName}` },
              { name: assetName, browser_download_url: `https://example.invalid/${assetName}` },
            ],
          }));
        }
        if (url.endsWith(`/${manifestName}`)) return mockResponse(JSON.stringify(manifest));
        return mockResponse(readFileSync(tarballPath));
      },
      onInstallRestart: vi.fn(),
    });

    await updater.check();
    await updater.download();
    await expect(updater.quitAndInstall()).rejects.toThrow(/packaged headless layout/i);
  });

  it('respects stable vs nightly channel selection', async () => {
    const { privatePem, publicPem } = makeKeyPair();
    const assetName = headlessTarballName('x64');
    const manifestName = headlessManifestName('x64');
    const nightlyManifest = signHeadlessManifest(
      { version: '2.0.0', tag: 'v2.0.0', asset: assetName, sha256: 'c'.repeat(64) },
      privatePem,
    );

    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/releases/latest')) {
        return mockResponse(JSON.stringify({
          tag_name: 'v2.0.0',
          draft: false,
          prerelease: true,
          assets: [
            { name: manifestName, browser_download_url: `https://example.invalid/${manifestName}` },
            { name: assetName, browser_download_url: `https://example.invalid/${assetName}` },
          ],
        }));
      }
      if (url.includes('/releases?per_page=')) {
        return mockResponse(JSON.stringify([{
          tag_name: 'v2.0.0',
          draft: false,
          prerelease: true,
          assets: [
            { name: manifestName, browser_download_url: `https://example.invalid/${manifestName}` },
            { name: assetName, browser_download_url: `https://example.invalid/${assetName}` },
          ],
        }]));
      }
      if (url.endsWith(`/${manifestName}`)) return mockResponse(JSON.stringify(nightlyManifest));
      return mockResponse('not found', 404);
    });

    const stableUpdater = createHeadlessUpdater({
      publicKey: publicPem,
      channel: () => 'stable',
      currentVersion: () => '1.0.0',
      updatesDir: makeTempDir('spillway-u1-'),
      appRoot: makeTempDir('spillway-r1-'),
      arch: 'x64',
      fetch: fetchMock,
      onInstallRestart: vi.fn(),
    });
    await stableUpdater.check();
    expect(stableUpdater.status().state).toBe('up-to-date');

    const nightlyUpdater = createHeadlessUpdater({
      publicKey: publicPem,
      channel: () => 'nightly',
      currentVersion: () => '1.0.0',
      updatesDir: makeTempDir('spillway-u2-'),
      appRoot: makeTempDir('spillway-r2-'),
      arch: 'x64',
      fetch: fetchMock,
      onInstallRestart: vi.fn(),
    });
    await nightlyUpdater.check();
    expect(nightlyUpdater.status()).toEqual({ state: 'available', version: '2.0.0', nightly: true });
  });
});
