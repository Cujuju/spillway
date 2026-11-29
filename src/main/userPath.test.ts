import { describe, expect, it } from 'vitest';
import { mergePaths, parseShellPath, userPath, withPath } from './userPath';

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

  it.runIf(process.platform === 'win32')('includes the user PATH even when the inherited PATH lacks it', async () => {
    const { value, error } = await userPath({ Path: String.raw`C:\Windows` });
    expect(error).toBeUndefined();
    const user = (await import('node:child_process')).execFileSync('powershell.exe', ['-NoProfile', '-Command', "[Environment]::GetEnvironmentVariable('Path', 'User')"], { encoding: 'utf8' });
    const first = user.trim().split(';').find(Boolean);
    if (first) expect(value.toLowerCase()).toContain(first.toLowerCase().replace(/\\+$/, ''));
  });
});
