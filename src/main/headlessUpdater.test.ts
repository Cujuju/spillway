import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHeadlessUpdater, detectManagedLayout, headlessManifestName, headlessTarballName,
  signHeadlessManifest, validateTarEntries, verifyHeadlessManifest,
} from './headlessUpdater';

const tempDirs: string[] = [];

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

function createTarGz(files: Record<string, string>, archivePath: string): string {
  const stage = makeTempDir('spillway-tar-src-');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(stage, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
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

describe('createHeadlessUpdater', () => {
  it('checks, downloads, verifies, atomically swaps current symlink, and invokes onInstallRestart', async () => {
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
    const sha256 = createTarGz({
      'spillway-headless-linux-x64/out/headless/index.js': 'console.log("v1.2.0");\n',
      'spillway-headless-linux-x64/bin/spillway-headless': '#!/usr/bin/env bash\n',
    }, tarballPath);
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
    const updater = createHeadlessUpdater({
      publicKey: publicPem,
      channel: () => 'stable',
      currentVersion: () => '1.0.0',
      updatesDir,
      appRoot: oldRelease,
      arch: 'x64',
      fetch: fetchMock,
      onInstallRestart,
    });

    await updater.check();
    expect(updater.status()).toEqual({ state: 'available', version: '1.2.0', nightly: false });

    await updater.download();
    expect(updater.status()).toEqual({ state: 'ready', version: '1.2.0', nightly: false });

    await updater.quitAndInstall();
    const newReleaseDir = path.join(installRoot, 'releases', 'v1.2.0');
    expect(readFileSync(path.join(newReleaseDir, 'out', 'headless', 'index.js'), 'utf8')).toContain('v1.2.0');
    expect(realpathSync(currentLink)).toBe(realpathSync(newReleaseDir));
    expect(onInstallRestart).toHaveBeenCalledTimes(1);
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
