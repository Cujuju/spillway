import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hashFileSha256, pruneProxyRuntime, stageProxyBinary } from './proxyRuntime';

const dirs: string[] = [];
const makeDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'spillway-runtime-test-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('proxyRuntime', () => {
  it('stages a content-addressed binary with executable permissions and reuses matching hashes', async () => {
    const root = makeDir();
    const source = path.join(root, 'cli-proxy-api');
    const runtimeDir = path.join(root, 'runtime');
    writeFileSync(source, '#!/bin/sh\necho proxy\n');
    if (process.platform !== 'win32') chmodSync(source, 0o755);

    const first = await stageProxyBinary(source, runtimeDir);
    expect(first.binaryHash).toBe(await hashFileSha256(source));
    expect(first.stagedPath).toBe(path.join(runtimeDir, first.binaryHash, 'cli-proxy-api'));
    expect(readFileSync(first.stagedPath, 'utf8')).toBe('#!/bin/sh\necho proxy\n');
    if (process.platform !== 'win32') {
      expect(statSync(first.stagedPath).mode & 0o111).not.toBe(0);
    }

    // Re-staging the same bytes reuses the existing inode without rewriting.
    const beforeIno = statSync(first.stagedPath).ino;
    const second = await stageProxyBinary(source, runtimeDir);
    expect(second).toEqual(first);
    expect(statSync(second.stagedPath).ino).toBe(beforeIno);
  });

  it('prunes unused hash directories while keeping the active hash and unrelated entries', () => {
    const root = makeDir();
    const runtimeDir = path.join(root, 'runtime');
    const active = 'a'.repeat(64);
    const stale = 'b'.repeat(64);
    mkdirSync(path.join(runtimeDir, active), { recursive: true });
    mkdirSync(path.join(runtimeDir, stale), { recursive: true });
    mkdirSync(path.join(runtimeDir, 'keep-notes'), { recursive: true });

    pruneProxyRuntime(active, runtimeDir);

    expect(existsSync(path.join(runtimeDir, active))).toBe(true);
    expect(existsSync(path.join(runtimeDir, stale))).toBe(false);
    expect(existsSync(path.join(runtimeDir, 'keep-notes'))).toBe(true);
  });

  it('stages Windows runtime binary outside $INSTDIR and keeps NSIS updates non-destructive', async () => {
    const root = makeDir();
    const source = path.join(root, 'cli-proxy-api.exe');
    writeFileSync(source, 'fake-win-binary');
    const staged = await stageProxyBinary(source, path.join(root, 'AppData', 'Roaming', 'Spillway', 'proxy', 'runtime'));
    const instDir = path.join(root, 'AppData', 'Local', 'Programs', 'Spillway');
    expect(staged.stagedPath.toLowerCase().startsWith(instDir.toLowerCase())).toBe(false);

    const nsh = readFileSync(path.resolve(import.meta.dirname, '../../resources/installer.nsh'), 'utf8');
    expect(nsh).toContain('$INSTDIR\\update-seed.bin');
    expect(nsh).not.toMatch(/taskkill|Stop-Process|cli-proxy-api\.exe.*kill/i);
  });

  it('stamps proxy builds deterministically from the fork commit date instead of wall-clock time', () => {
    const script = readFileSync(path.resolve(import.meta.dirname, '../../scripts/build-proxy.mjs'), 'utf8');
    expect(script).toContain("git', ['log', '-1', '--format=%cI', 'HEAD']");
    expect(script).toContain('-buildid=');
    expect(script).not.toContain('BuildDate: new Date().toISOString()');
  });
});
