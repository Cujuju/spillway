import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeStartupEnvHash } from './proxyHandoff';
import { mergePaths, parseShellPath, userPath, withPath } from './userPath';

afterEach(() => vi.unstubAllEnvs());

describe('userPath', () => {
  it('puts current entries first and keeps inherited ones the current PATH lacks', () => {
    const fresh = String.raw`C:\Windows;C:\Users\me\AppData\Local\agy\bin`;
    const inherited = String.raw`E:\app\node_modules\.bin;c:\windows\;C:\Windows`;
    expect(mergePaths(fresh, inherited, 'win32')).toBe(String.raw`C:\Windows;C:\Users\me\AppData\Local\agy\bin;E:\app\node_modules\.bin`);
  });

  it('compares POSIX entries case-sensitively and drops empty ones', () => {
    expect(mergePaths('/usr/bin::/Users/me/.local/bin', '/usr/bin/:/USR/BIN', 'darwin')).toBe('/usr/bin:/Users/me/.local/bin:/USR/BIN');
  });

  it('reads PATH between the markers and ignores profile output', () => {
    expect(parseShellPath('welcome banner\n__SPILLWAY_PATH__/a:/b__SPILLWAY_PATH__')).toBe('/a:/b');
    expect(parseShellPath('no markers')).toBeNull();
  });

  it('leaves exactly one PATH key so the child cannot read a stale case variant', () => {
    expect(withPath({ PATH: 'old', Path: 'old2', HOME: 'h' }, 'new', 'win32')).toEqual({ Path: 'new', HOME: 'h' });
    expect(withPath({ PATH: 'old', Path: 'other' }, 'new', 'linux')).toEqual({ PATH: 'new', Path: 'other' });
  });

  it.skipIf(process.platform === 'win32')('gives an AppImage the same PATH and proxy environment after a restart', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'spillway-path-test-'));
    try {
      // Runs the lookup without this user's shell profiles, so the shell reports the inherited PATH.
      const shell = path.join(dir, 'shell');
      writeFileSync(shell, '#!/bin/sh\neval "$2"\n', { mode: 0o755 });
      vi.stubEnv('SHELL', shell);
      vi.stubEnv('APPIMAGE', '/opt/Spillway.AppImage');
      /** What electron-builder's AppRun exports, from the PATH the previous launch passed on. */
      const launch = async (appDir: string) => {
        vi.stubEnv('APPDIR', appDir);
        vi.stubEnv('PATH', `${appDir}:${appDir}/usr/sbin:${process.env.PATH}`);
        return userPath();
      };
      vi.stubEnv('PATH', '/usr/bin:/bin');
      const first = await launch('/tmp/.mount_SpillwAAAAAA');
      const second = await launch('/tmp/.mount_SpillwBBBBBB');
      expect(first.error).toBeUndefined();
      expect(second).toEqual(first);
      expect(second.value).not.toContain('.mount_Spillw');
      const hash = (value: string) => computeStartupEnvHash({ path: value, captureDir: 'c', captureKey: 'k', configFile: 'f', proxyDir: 'p', port: 1, allowLan: false });
      expect(hash(second.value)).toBe(hash(first.value));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform === 'win32')('keeps every entry outside an AppImage', async () => {
    vi.stubEnv('SHELL', '/nonexistent-shell');
    const { value } = await userPath({ PATH: '/tmp/.mount_OtherXXXXXX:/usr/bin', APPDIR: '/usr' });
    expect(value).toBe('/tmp/.mount_OtherXXXXXX:/usr/bin');
  });

  it.runIf(process.platform === 'win32')('includes the user PATH even when the inherited PATH lacks it', async () => {
    const { value, error } = await userPath({ Path: String.raw`C:\Windows` });
    expect(error).toBeUndefined();
    const user = (await import('node:child_process')).execFileSync('powershell.exe', ['-NoProfile', '-Command', "[Environment]::GetEnvironmentVariable('Path', 'User')"], { encoding: 'utf8' });
    const first = user.trim().split(';').find(Boolean);
    if (first) expect(value.toLowerCase()).toContain(first.toLowerCase().replace(/\\+$/, ''));
  });
});
