import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createNodeRuntime } from './nodeRuntime';
import { setHostRuntime } from './runtime';

const execute = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile: execute }));
vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(),
  accessSync: () => { throw Object.assign(new Error('Permission denied'), { code: 'EACCES' }); },
}));
afterEach(() => { setHostRuntime(null); vi.unstubAllGlobals(); execute.mockReset(); });

function useDesktopRuntime() {
  const base = createNodeRuntime();
  setHostRuntime({ ...base, capabilities: { ...base.capabilities, dialogs: true } });
}

it('applies the Linux drop-in through pkexec and removes its private staging file afterward', async () => {
  useDesktopRuntime();
  vi.stubGlobal('process', { ...process, platform: 'linux', getuid: () => 1000 });
  let staged = '';
  execute.mockImplementation((command: string, args: string[], done: (err: Error | null) => void) => {
    expect(command).toBe('pkexec');
    expect(args.slice(0, 2)).toEqual(['/bin/sh', '-c']);
    const source = /\/bin\/cp '([^']+)'/.exec(args[2]!)![1]!;
    staged = source;
    expect(JSON.parse(readFileSync(source, 'utf8')).env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:8317');
    expect(args[2]).toContain("'/etc/claude-code/managed-settings.d/spillway.json'");
    done(null);
  });
  const { applyManagedPolicy } = await import('./managedPolicy');
  await applyManagedPolicy({ endpoint: 'http://127.0.0.1:8317', key: 'test-client' });
  expect(() => readFileSync(staged)).toThrow();
});

it.each([[126, 'Administrator approval was declined'], ['ENOENT', 'Install polkit']] as const)(
  'surfaces Linux elevation failure %s', async (code, message) => {
    useDesktopRuntime();
    vi.stubGlobal('process', { ...process, platform: 'linux', getuid: () => 1000 });
    execute.mockImplementation((_command: string, _args: string[], done: (err: Error) => void) => done(Object.assign(new Error('failed'), { code })));
    const { applyManagedPolicy } = await import('./managedPolicy');
    await expect(applyManagedPolicy({ endpoint: 'http://127.0.0.1:8317', key: 'test-client' })).rejects.toThrow(message);
  },
);

it('writes and removes the Linux drop-in directly as root in the supplied directory', async () => {
  setHostRuntime(createNodeRuntime());
  vi.stubGlobal('process', { ...process, platform: 'linux', getuid: () => 0 });
  const dir = mkdtempSync(path.join(tmpdir(), 'spillway-policy-test-'));
  try {
    const file = path.join(dir, 'managed-settings.d', 'spillway.json').replaceAll('\\', '/');
    const target = { endpoint: 'http://127.0.0.1:8317', key: 'test-client' };
    const { applyManagedPolicy, policyText, undoManagedPolicy } = await import('./managedPolicy');
    await applyManagedPolicy(target, file);
    expect(readFileSync(file, 'utf8')).toBe(policyText(target));
    await undoManagedPolicy(target, file);
    expect(existsSync(file)).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('uses non-interactive sudo on headless Linux instead of pkexec', async () => {
  setHostRuntime(createNodeRuntime());
  vi.stubGlobal('process', { ...process, platform: 'linux', getuid: () => 1000 });
  execute.mockImplementation((command: string, args: string[], done: (err: Error | null) => void) => {
    expect(command).toBe('sudo');
    expect(args.slice(0, 3)).toEqual(['-n', '/bin/sh', '-c']);
    expect(args[3]).toContain("'/etc/claude-code/managed-settings.d/spillway.json'");
    done(null);
  });
  const { applyManagedPolicy } = await import('./managedPolicy');
  await applyManagedPolicy({ endpoint: 'http://127.0.0.1:8317', key: 'test-client' });
  expect(execute).toHaveBeenCalledOnce();
});

it('surfaces a clear headless Linux error when passwordless sudo fails', async () => {
  setHostRuntime(createNodeRuntime());
  vi.stubGlobal('process', { ...process, platform: 'linux', getuid: () => 1000 });
  execute.mockImplementation((_command: string, _args: string[], done: (err: Error) => void) =>
    done(Object.assign(new Error('sudo failed'), { stderr: 'sudo: a password is required' })));
  const { applyManagedPolicy } = await import('./managedPolicy');
  await expect(applyManagedPolicy({ endpoint: 'http://127.0.0.1:8317', key: 'test-client' }))
    .rejects.toThrow(/root permissions or passwordless sudo.*\/etc\/claude-code\/managed-settings\.d\/spillway\.json/);
});
