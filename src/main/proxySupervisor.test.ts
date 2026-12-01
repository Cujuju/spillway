import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeSettings, type AppSettings } from '@shared/settings';
import { parseBuildInfo } from '@shared/buildInfo';

class Child extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  constructor(readonly pid: number | undefined) { super(); }
  kill = vi.fn((_signal?: NodeJS.Signals) => { this.emit('exit', 0, null); return true; });
}
let settings: AppSettings;
const journalDatabaseKey = randomBytes(32).toString('hex');
const children: Child[] = [];
const spawn = vi.fn(() => {
  const child = new Child(children.length + 1);
  children.push(child);
  return child;
});
const ping = vi.fn();
const shutdown = vi.fn(async () => { children.at(-1)?.emit('exit', 0, null); return true; });
const writeProxyConfig = vi.fn<() => string | null>();
const configFile = '/test/config.yaml';
const renameError = () => Object.assign(new Error('EPERM replacing config.yaml'), { code: 'EPERM', syscall: 'rename', dest: configFile });
vi.mock('node:child_process', () => ({ spawn, execFile: vi.fn() }));
vi.mock('node:fs', () => ({ existsSync: () => false, createWriteStream: () => ({ write: vi.fn(), end: vi.fn(), on: vi.fn() }) }));
vi.mock('electron', () => ({ app: { commandLine: { getSwitchValue: () => '' } } }));
vi.mock('./paths', () => ({ activityStorage: () => ({ verifyActive: vi.fn() }),
  appPaths: { captureDir: 'capture-storage', proxyConfigFile: configFile }, resolveProxyExecutable: () => 'test-proxy' }));
vi.mock('./proxyLaunch', async (importOriginal) => ({
  captureJournalKey: (await importOriginal<typeof import('./proxyLaunch')>()).captureJournalKey,
  newSupervisorPassword: () => 'test-password', portInUse: async () => false, SUPERVISOR_PASSWORD_ENV: 'TEST_PASSWORD',
  watchUserConfig: () => ({}), writeProxyConfig,
}));
vi.mock('./userPath', async (importOriginal) => ({
  withPath: (await importOriginal<typeof import('./userPath')>()).withPath, userPath: async () => ({ value: 'user-path' }),
}));
vi.mock('./settingsStore', () => ({ getSettings: () => settings, getSecrets: () => ({ databaseKey: journalDatabaseKey }) }));
vi.mock('./managementClient', () => ({ management: { configure: vi.fn(), ping, shutdown } }));

let proxy: (typeof import('./proxySupervisor'))['proxy'];
beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.clearAllMocks();
  writeProxyConfig.mockReset().mockReturnValue(null);
  children.length = 0;
  settings = normalizeSettings({});
  ping.mockResolvedValue(parseBuildInfo('1', 'test', null));
  ({ proxy } = await import('./proxySupervisor'));
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('applying proxy config', () => {
  it('reports a startup write failure without spawning', async () => {
    writeProxyConfig.mockImplementation(() => { throw renameError(); });
    await proxy.start();
    expect(spawn).not.toHaveBeenCalled();
    expect(writeProxyConfig).toHaveBeenCalledOnce();
    expect(proxy.getStatus()).toMatchObject({ state: 'crashed', lastError: expect.stringContaining('EPERM replacing config.yaml') });
    expect(proxy.logs.all().at(-1)?.text).toContain('EPERM replacing config.yaml');
    await expect(proxy.restart({ throwOnConfigError: true })).rejects.toThrow('EPERM replacing config.yaml');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('shares a Windows retry and rebuilds from current settings', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32' });
    await proxy.start();
    const inputs = vi.fn((port: number) => port);
    writeProxyConfig.mockImplementation(() => { inputs(settings.proxy.port); return null; })
      .mockImplementationOnce(() => { inputs(settings.proxy.port); throw renameError(); });
    const first = proxy.applyConfig();
    await Promise.resolve();
    const latestPort = settings.proxy.port + 1;
    settings.proxy.port = latestPort;
    const second = proxy.applyConfig();
    expect(inputs).toHaveBeenCalledOnce();
    await vi.runAllTimersAsync();
    await Promise.all([first, second]);
    expect(inputs).toHaveBeenCalledTimes(2);
    expect(inputs).toHaveBeenLastCalledWith(latestPort);
    expect(proxy.getStatus().lastError).toBeNull();
  });

  it('applies once after a hold writes the user config', async () => {
    await proxy.start();
    writeProxyConfig.mockClear();
    let userConfig = '';
    const writtenConfigs: string[] = [];
    writeProxyConfig.mockImplementation(() => { writtenConfigs.push(userConfig); return null; });
    let finishInstall!: () => void;
    const installFinished = new Promise<void>((resolve) => { finishInstall = resolve; });
    const holding = proxy.holdConfig(async () => {
      await installFinished;
      userConfig = 'installed plugin';
      return userConfig;
    });
    const settled = vi.fn();
    const applies = [proxy.applyConfig().then(settled), proxy.applyConfig().then(settled)];

    await Promise.resolve();
    expect(writeProxyConfig).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();

    finishInstall();
    await expect(holding).resolves.toBe('installed plugin');
    await Promise.all(applies);
    expect(writtenConfigs).toEqual(['installed plugin']);
  });

  it('reports an exhausted retry and clears its error on a later apply', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32' });
    await proxy.start();
    writeProxyConfig.mockImplementation(() => { throw renameError(); });
    const failed = expect(proxy.applyConfig()).rejects.toThrow('EPERM replacing config.yaml');
    await vi.runAllTimersAsync();
    await failed;
    expect(proxy.getStatus()).toMatchObject({ state: 'running', lastError: expect.stringContaining('EPERM replacing config.yaml') });
    expect(proxy.logs.all().filter((line) => line.text.includes('EPERM replacing config.yaml'))).toHaveLength(1);
    writeProxyConfig.mockReturnValue(null);
    await proxy.applyConfig();
    expect(proxy.getStatus().lastError).toBeNull();
    writeProxyConfig.mockImplementationOnce(() => { throw new Error('disk failure'); });
    await expect(proxy.applyConfig()).rejects.toThrow('disk failure');
    children[0]!.emit('error', new Error('unrelated child error'));
    await proxy.applyConfig();
    expect(proxy.getStatus().lastError).toBe('unrelated child error');
  });

  it('abandons a delayed retry when the child stops', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32' });
    await proxy.start();
    writeProxyConfig.mockImplementationOnce(() => { throw renameError(); });
    const applying = expect(proxy.applyConfig()).rejects.toThrow('Proxy stopped before applying config');
    await Promise.resolve();
    await proxy.stop();
    await vi.runAllTimersAsync();
    await applying;
    expect(writeProxyConfig).toHaveBeenCalledTimes(2);
  });

  it('keeps a config failure visible when a slow proxy becomes ready', async () => {
    ping.mockResolvedValue(null);
    const starting = proxy.start();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    writeProxyConfig.mockImplementationOnce(() => { throw new Error('config disk failure'); });
    await expect(proxy.applyConfig()).rejects.toThrow('config disk failure');
    await vi.advanceTimersByTimeAsync(30_000);
    await starting;
    expect(proxy.getStatus().lastError).toContain('config disk failure');
    ping.mockResolvedValue(parseBuildInfo('1', 'test', null));
    await vi.advanceTimersByTimeAsync(250);
    expect(proxy.getStatus()).toMatchObject({ state: 'running', lastError: expect.stringContaining('config disk failure') });
  });
});

describe('proxy lifecycle', () => {
  it('starts the proxy with the current user PATH as its only PATH key', async () => {
    await proxy.start();
    const env = (spawn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env;
    expect(Object.entries(env).filter(([key]) => key.toUpperCase() === 'PATH')).toEqual([[process.platform === 'win32' ? 'Path' : 'PATH', 'user-path']]);
    await proxy.stop();
  });

  it('releases an asynchronously failed spawn without needing an exit event', async () => {
    const failed = new Child(undefined);
    spawn.mockReturnValueOnce(failed);
    ping.mockResolvedValueOnce(null);
    const starting = proxy.start();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    failed.emit('error', new Error('ENOENT'));
    failed.emit('close', -1, null);
    await vi.advanceTimersByTimeAsync(250);
    await starting;
    expect(proxy.getStatus()).toMatchObject({ state: 'crashed', pid: null, lastError: 'ENOENT' });
    await proxy.stop();
    await proxy.start();
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(proxy.isRunning()).toBe(true);
    failed.emit('error', new Error('late old error'));
    expect(proxy.isRunning()).toBe(true);
    await proxy.stop();
    expect(proxy.getStatus().state).toBe('stopped');
  });

  it('marks a live proxy running when it answers after the startup window', async () => {
    ping.mockResolvedValue(null);
    const starting = proxy.start();
    await vi.advanceTimersByTimeAsync(30_000);
    await starting;
    expect(proxy.getStatus()).toMatchObject({ state: 'starting', pid: 1, lastError: 'Proxy did not become ready' });
    ping.mockResolvedValue(parseBuildInfo('1', 'test', null));
    await vi.advanceTimersByTimeAsync(250);
    expect(proxy.getStatus()).toMatchObject({ state: 'running', pid: 1, lastError: null });
    expect(spawn).toHaveBeenCalledOnce();
    await proxy.stop();
    expect(proxy.getStatus().state).toBe('stopped');
  });

  it('stops watching a slow proxy that exits before answering', async () => {
    ping.mockResolvedValue(null);
    settings = normalizeSettings({ ...settings, proxy: { ...settings.proxy, restartOnCrash: false } });
    const starting = proxy.start();
    await vi.advanceTimersByTimeAsync(30_000);
    await starting;
    children[0]!.emit('exit', 1, null);
    ping.mockResolvedValue(parseBuildInfo('1', 'test', null));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(proxy.getStatus().state).toBe('crashed');
  });

  it('retains a live child on a non-spawn error', async () => {
    await proxy.start();
    const pid = proxy.getStatus().pid;
    children[0]!.emit('error', new Error('kill failed'));
    await proxy.start();
    expect(spawn).toHaveBeenCalledOnce();
    expect(proxy.getStatus()).toMatchObject({ state: 'running', pid, lastError: 'kill failed' });
    await proxy.stop();
    expect(proxy.getStatus().state).toBe('stopped');
  });

  it('does not restart when automatic restart is disabled during backoff', async () => {
    await proxy.start();
    children[0]!.emit('exit', 1, null);
    settings = normalizeSettings({ ...settings, proxy: { ...settings.proxy, restartOnCrash: false } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawn).toHaveBeenCalledOnce();
    expect(proxy.getStatus().state).toBe('crashed');
  });

  it('cancels a pending restart when stopped with no child', async () => {
    await proxy.start();
    children[0]!.emit('exit', 1, null);
    await proxy.stop();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(spawn).toHaveBeenCalledOnce();
    expect(proxy.getStatus().state).toBe('stopped');
  });

  it('hard-kills a proxy that ignores the shutdown request and SIGTERM, and never waits forever', async () => {
    await proxy.start();
    const child = children[0]!;
    shutdown.mockResolvedValueOnce(false);
    // POSIX semantics: the proxy handles SIGTERM, so only SIGKILL ends it.
    child.kill.mockImplementation((signal?: NodeJS.Signals) => { if (signal === 'SIGKILL') child.emit('exit', null, 'SIGKILL'); return true; });
    const stopping = proxy.stop();
    await vi.advanceTimersByTimeAsync(8_000);
    await stopping;
    expect(child.kill.mock.calls).toEqual([['SIGKILL']]);
    expect(proxy.getStatus().state).toBe('stopped');

    await proxy.start();
    const stuck = children[1]!;
    shutdown.mockResolvedValueOnce(false);
    stuck.kill.mockImplementation(() => true);
    const stuckStop = proxy.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    await stuckStop;
    expect(proxy.getStatus().lastError).toMatch(/did not exit after SIGKILL/);
  });

  it('still restarts a crashed proxy when enabled', async () => {
    await proxy.start();
    children[0]!.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(proxy.isRunning()).toBe(true);
    await proxy.stop();
  });
});
