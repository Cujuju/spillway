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
  unref = vi.fn();
}
let settings: AppSettings;
let binaryHash = '1'.repeat(64);
let consumedHandoff: import('./proxyHandoff').ConsumedProxyHandoff | null = null;
let alivePids = new Set<number>();
const journalDatabaseKey = randomBytes(32).toString('hex');
const children: Child[] = [];
const spawn = vi.fn(() => {
  const child = new Child(children.length + 1);
  if (child.pid !== undefined) alivePids.add(child.pid);
  children.push(child);
  return child;
});
const ping = vi.fn();
const shutdown = vi.fn(async () => {
  const last = children.at(-1);
  if (last?.pid !== undefined) alivePids.delete(last.pid);
  last?.emit('exit', 0, null);
  return true;
});
const shutdownAt = vi.fn(async () => { alivePids.clear(); return true; });
const handoff = vi.fn(async (graceMs = 60_000) => ({
  handoffToken: 't'.repeat(64),
  graceMs,
  expiresAt: new Date(Date.now() + graceMs).toISOString(),
}));
const claim = vi.fn(async () => ({ build: parseBuildInfo('1', 'adopted', null), parentPid: process.pid }));
const writeProxyHandoff = vi.fn();
const consumeProxyHandoff = vi.fn(() => {
  const next = consumedHandoff;
  consumedHandoff = null;
  return next;
});
const pruneProxyRuntime = vi.fn();
const stageProxyBinary = vi.fn(async (exe: string) => ({ stagedPath: `/test/proxy/runtime/${binaryHash}/${exe}`, binaryHash }));
const writeProxyConfig = vi.fn<() => string | null>();
const configFile = '/test/config.yaml';
const renameError = () => Object.assign(new Error('EPERM replacing config.yaml'), { code: 'EPERM', syscall: 'rename', dest: configFile });
vi.mock('node:child_process', () => ({ spawn, execFile: vi.fn() }));
vi.mock('node:fs', () => ({
  existsSync: () => false,
  mkdirSync: vi.fn(),
  openSync: vi.fn(() => 99),
  closeSync: vi.fn(),
  renameSync: vi.fn(),
  createWriteStream: () => ({ write: vi.fn(), end: vi.fn(), on: vi.fn() }),
}));
vi.mock('electron', () => ({ app: { isPackaged: true, commandLine: { getSwitchValue: () => '' } } }));
vi.mock('./paths', () => ({ activityStorage: () => ({ verifyActive: vi.fn() }),
  appPaths: {
    captureDir: 'capture-storage',
    proxyDir: '/test/proxy',
    proxyConfigFile: configFile,
    proxyLogFile: '/test/proxy/proxy.log',
    proxyErrLogFile: '/test/proxy/proxy.err.log',
    proxyAppLogFile: '/test/proxy/supervisor.log',
    proxyHandoffFile: '/test/proxy/handoff.json',
    proxyRuntimeDir: '/test/proxy/runtime',
  }, resolveProxyExecutable: () => 'test-proxy' }));
vi.mock('./proxyRuntime', () => ({
  stageProxyBinary,
  pruneProxyRuntime,
}));
vi.mock('./proxyHandoff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./proxyHandoff')>()),
  writeProxyHandoff,
  consumeProxyHandoff,
}));
vi.mock('./proxyLogTailer', () => ({
  ProxyLogTailer: class {
    start = vi.fn();
    poll = vi.fn();
    stop = vi.fn();
  },
}));
vi.mock('./proxyProcess', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./proxyProcess')>();
  return {
    ...orig,
    createAdoptedProxy: (pid: number, bh: string, eh: string, onExit: () => void) =>
      orig.createAdoptedProxy(pid, bh, eh, onExit, (p) => alivePids.has(p)),
    isPidAlive: (pid: number) => alivePids.has(pid),
    waitForPidExit: async (pid: number) => !alivePids.has(pid),
    killPid: vi.fn((pid: number) => { alivePids.delete(pid); return true; }),
  };
});
vi.mock('./proxyLaunch', async (importOriginal) => ({
  captureJournalKey: (await importOriginal<typeof import('./proxyLaunch')>()).captureJournalKey,
  newSupervisorPassword: () => 'test-password', portInUse: async () => false, SUPERVISOR_PASSWORD_ENV: 'TEST_PASSWORD',
  watchUserConfig: () => () => undefined, writeProxyConfig,
}));
vi.mock('./userPath', async (importOriginal) => ({
  withPath: (await importOriginal<typeof import('./userPath')>()).withPath, userPath: async () => ({ value: 'user-path' }),
}));
vi.mock('./settingsStore', () => ({ getSettings: () => settings, getSecrets: () => ({ databaseKey: journalDatabaseKey, managementKey: 'stable-mgmt-key' }) }));
vi.mock('./managementClient', () => ({ management: { configure: vi.fn(), ping, shutdown, shutdownAt, handoff, claim } }));

let proxy: (typeof import('./proxySupervisor'))['proxy'];
beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.clearAllMocks();
  binaryHash = '1'.repeat(64);
  consumedHandoff = null;
  alivePids = new Set<number>();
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
    vi.stubGlobal('process', { ...process, platform: 'linux' });
    await proxy.start();
    const child = children[0]!;
    shutdown.mockResolvedValueOnce(false);
    // POSIX semantics: the proxy handles SIGTERM, so only SIGKILL ends it.
    child.kill.mockImplementation((signal?: NodeJS.Signals) => { if (signal === 'SIGKILL') child.emit('exit', null, 'SIGKILL'); return true; });
    const stopping = proxy.stop();
    await vi.advanceTimersByTimeAsync(8_000);
    await stopping;
    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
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

  it('ends a proxy that is not listening yet with SIGTERM instead of waiting out the grace period', async () => {
    vi.stubGlobal('process', { ...process, platform: 'linux' });
    ping.mockResolvedValue(null);
    const starting = proxy.start();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    shutdown.mockResolvedValueOnce(false);
    const stoppedAt = vi.fn();
    const started = Date.now();
    void proxy.stop().then(() => stoppedAt(Date.now() - started));
    await vi.advanceTimersByTimeAsync(10_000);
    await starting;
    expect(stoppedAt).toHaveBeenCalledWith(0);
    expect(children[0]!.kill.mock.calls).toEqual([['SIGTERM']]);
    expect(proxy.getStatus().state).toBe('stopped');
  });

  it('repeats the shutdown request on Windows until a starting proxy accepts it', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32' });
    ping.mockResolvedValue(null);
    const starting = proxy.start();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    shutdown.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    const stopping = proxy.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(shutdown).toHaveBeenCalledTimes(3);
    await Promise.all([starting, stopping]);
    expect(children[0]!.kill).not.toHaveBeenCalled();
    expect(proxy.getStatus().state).toBe('stopped');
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

describe('settings saved around a start', () => {
  const save = (patch: Partial<AppSettings['proxy']>) => {
    const prev = settings;
    settings = normalizeSettings({ ...prev, proxy: { ...prev.proxy, ...patch } });
    return proxy.syncSettings(prev, settings);
  };

  it('starts once, on the port saved while the binary was being staged', async () => {
    let finishStaging!: () => void;
    const staging = new Promise<void>((resolve) => { finishStaging = resolve; });
    stageProxyBinary.mockImplementationOnce(async (exe) => { await staging; return { stagedPath: exe, binaryHash }; });
    const starting = proxy.start();
    await vi.waitFor(() => expect(stageProxyBinary).toHaveBeenCalledOnce());
    const saving = save({ port: 5002 });
    finishStaging();
    await Promise.all([starting, saving]);
    expect(spawn).toHaveBeenCalledOnce();
    expect(proxy.getStatus()).toMatchObject({ state: 'running', port: 5002 });
  });

  it.each([{ port: 5002 }, { firstByteTimeoutSeconds: 77 }])('restarts a proxy that is not ready yet to apply %o', async (patch) => {
    const written: AppSettings['proxy'][] = [];
    writeProxyConfig.mockImplementation(() => { written.push(settings.proxy); return null; });
    ping.mockResolvedValue(null);
    const starting = proxy.start();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    ping.mockResolvedValue(parseBuildInfo('1', 'test', null));
    const saving = save(patch);
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([starting, saving]);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(written.at(-1)).toMatchObject(patch);
    expect(proxy.getStatus()).toMatchObject({ state: 'running', port: settings.proxy.port });
  });

  it('rewrites the config of a running proxy without restarting it', async () => {
    await proxy.start();
    writeProxyConfig.mockClear();
    await save({ firstByteTimeoutSeconds: 77 });
    expect(writeProxyConfig).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();
  });

  it('keeps a stopped proxy stopped', async () => {
    await proxy.start();
    await proxy.stop();
    await save({ port: 5002 });
    await save({ firstByteTimeoutSeconds: 77 });
    expect(spawn).toHaveBeenCalledOnce();
    expect(proxy.getStatus().state).toBe('stopped');
  });

  it('does not report a proxy that answers while it is being stopped as running', async () => {
    let answer!: () => void;
    ping.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve(parseBuildInfo('1', 'test', null)); }));
    const ready = vi.fn();
    proxy.on('ready', ready);
    const starting = proxy.start();
    await vi.waitFor(() => expect(ping).toHaveBeenCalledOnce());
    let finishShutdown!: () => void;
    shutdown.mockImplementationOnce(() => new Promise((resolve) => {
      finishShutdown = () => { children[0]!.emit('exit', 0, null); resolve(true); };
    }));
    const stopping = proxy.stop();
    answer();
    await starting;
    expect(ready).not.toHaveBeenCalled();
    expect(proxy.getStatus().state).toBe('stopping');
    finishShutdown();
    await stopping;
    expect(proxy.getStatus().state).toBe('stopped');
  });

  it('lets a stop during the restart from a save win', async () => {
    await proxy.start();
    let finishShutdown!: () => void;
    shutdown.mockImplementationOnce(() => new Promise((resolve) => {
      finishShutdown = () => { children[0]!.emit('exit', 0, null); resolve(true); };
    }));
    const saving = save({ port: 5002 });
    await vi.waitFor(() => expect(shutdown).toHaveBeenCalledOnce());
    const stopping = proxy.stop();
    finishShutdown();
    await Promise.all([saving, stopping]);
    expect(spawn).toHaveBeenCalledOnce();
    expect(proxy.getStatus().state).toBe('stopped');
  });
});

describe('proxy handoff and adoption', () => {
  it('hands off a running proxy without stopping it and adopts it on matching hash and env', async () => {
    await proxy.start();
    expect(spawn).toHaveBeenCalledOnce();
    const pid = proxy.getStatus().pid!;

    const result = await proxy.handoff(async () => ({ drained: true, lastEventId: 'boot1234-42' }));
    expect(result).toEqual({ handedOff: true, drained: true });
    expect(handoff).toHaveBeenCalledOnce();
    expect(shutdown).not.toHaveBeenCalled();
    expect(writeProxyHandoff).toHaveBeenCalledOnce();

    const savedState = writeProxyHandoff.mock.calls[0]![1] as import('./proxyHandoff').ProxyHandoffState;
    expect(savedState).toMatchObject({ pid, port: settings.proxy.port, binaryHash, lastEventId: 'boot1234-42' });

    // Next Electron process starts with the same binary & env hashes: adopts without spawning.
    consumedHandoff = { state: savedState, expired: false };
    const readyIds: (string | null | undefined)[] = [];
    proxy.on('ready', (lastEventId?: string | null) => readyIds.push(lastEventId));

    await proxy.start();
    expect(claim).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce(); // zero new spawns!
    expect(proxy.getStatus()).toMatchObject({ state: 'running', pid });
    expect(readyIds).toEqual(['boot1234-42']);
    expect(pruneProxyRuntime).toHaveBeenCalledWith(binaryHash, '/test/proxy/runtime');

    // Normal Quit still stops an adopted proxy immediately.
    shutdown.mockImplementationOnce(async () => { alivePids.delete(pid); return true; });
    await proxy.stop();
    expect(shutdown).toHaveBeenCalledOnce();
    expect(proxy.getStatus().state).toBe('stopped');
  });

  it('keeps an adopted proxy alive when applyOnce throws after a successful claim', async () => {
    await proxy.start();
    const pid = proxy.getStatus().pid!;
    await proxy.handoff(async () => ({ drained: true, lastEventId: 'boot1-5' }));
    const savedState = writeProxyHandoff.mock.calls[0]![1] as import('./proxyHandoff').ProxyHandoffState;

    consumedHandoff = { state: savedState, expired: false };
    writeProxyConfig.mockImplementationOnce(() => { throw new Error('disk full'); });

    await expect(proxy.start({ throwOnConfigError: true })).rejects.toThrow('disk full');
    expect(claim).toHaveBeenCalledOnce();
    expect(shutdownAt).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledOnce(); // healthy adopted proxy was NOT killed or replaced!
    expect(proxy.getStatus()).toMatchObject({ state: 'running', pid, lastError: expect.stringContaining('disk full') });

    shutdown.mockImplementationOnce(async () => { alivePids.delete(pid); return true; });
    await proxy.stop();
  });

  it('falls back to graceful stop and respawn when claim fails on matching hashes', async () => {
    await proxy.start();
    const oldPid = proxy.getStatus().pid!;
    await proxy.handoff(async () => ({ drained: true, lastEventId: null }));
    const savedState = writeProxyHandoff.mock.calls[0]![1] as import('./proxyHandoff').ProxyHandoffState;

    consumedHandoff = { state: savedState, expired: false };
    claim.mockRejectedValueOnce(new Error('401 invalid token')).mockRejectedValueOnce(new Error('401 invalid token'));

    await proxy.start();
    expect(shutdownAt).toHaveBeenCalledOnce();
    expect(alivePids.has(oldPid)).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(proxy.getStatus().state).toBe('running');
    await proxy.stop();
  });

  it('shuts down a claimed proxy if stop() races while claim is in flight', async () => {
    await proxy.start();
    const pid = proxy.getStatus().pid!;
    await proxy.handoff(async () => ({ drained: true, lastEventId: null }));
    const savedState = writeProxyHandoff.mock.calls[0]![1] as import('./proxyHandoff').ProxyHandoffState;

    consumedHandoff = { state: savedState, expired: false };
    let resolveClaim!: (value: { build: ReturnType<typeof parseBuildInfo>; parentPid: number }) => void;
    claim.mockImplementationOnce(() => new Promise((resolve) => { resolveClaim = resolve; }));

    const starting = proxy.start();
    await vi.waitFor(() => expect(claim).toHaveBeenCalledOnce());
    const stopping = proxy.stop();
    resolveClaim({ build: parseBuildInfo('1', 'adopted', null), parentPid: process.pid });
    await Promise.all([starting, stopping]);

    expect(shutdownAt).toHaveBeenCalledOnce();
    expect(alivePids.has(pid)).toBe(false);
    expect(proxy.getStatus().state).toBe('stopped');
  });

  it('sends SIGTERM to an adopted proxy that refuses the shutdown request', async () => {
    vi.stubGlobal('process', { ...process, platform: 'linux' });
    const { killPid } = await import('./proxyProcess');
    await proxy.start();
    const pid = proxy.getStatus().pid!;
    await proxy.handoff(async () => ({ drained: true, lastEventId: null }));
    consumedHandoff = { state: writeProxyHandoff.mock.calls[0]![1] as import('./proxyHandoff').ProxyHandoffState, expired: false };
    await proxy.start();
    // The adopted proxy signals through the real process.kill.
    const signals: unknown[] = [];
    const kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => { signals.push(signal); alivePids.delete(pid); return true; });
    try {
      shutdown.mockResolvedValueOnce(false);
      await proxy.stop();
    } finally { kill.mockRestore(); }
    expect(signals).toEqual(['SIGTERM']);
    expect(killPid).not.toHaveBeenCalled();
    expect(proxy.getStatus().state).toBe('stopped');
  });

  it('detects unexpected exit of an adopted proxy via PID monitor and restarts it on crash', async () => {
    await proxy.start();
    const pid = proxy.getStatus().pid!;
    await proxy.handoff(async () => ({ drained: true, lastEventId: null }));
    const savedState = writeProxyHandoff.mock.calls[0]![1] as import('./proxyHandoff').ProxyHandoffState;

    consumedHandoff = { state: savedState, expired: false };
    await proxy.start();
    expect(proxy.getStatus()).toMatchObject({ state: 'running', pid });

    // Simulate adopted proxy dying unexpectedly: 2s monitor detects it and crash-restarts.
    const crashed = vi.fn();
    proxy.on('crashed', crashed);
    alivePids.delete(pid);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(crashed).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(proxy.getStatus().state).toBe('running');
    await proxy.stop();
  });

  it('gracefully stops and respawns when the staged binary hash changed across handoff', async () => {
    await proxy.start();
    const oldPid = proxy.getStatus().pid!;
    await proxy.handoff(async () => ({ drained: true, lastEventId: 'boot1234-9' }));
    const savedState = writeProxyHandoff.mock.calls[0]![1] as import('./proxyHandoff').ProxyHandoffState;

    // Simulate updated proxy binary in the new app build.
    binaryHash = '2'.repeat(64);
    consumedHandoff = { state: savedState, expired: false };

    await proxy.start();
    expect(claim).toHaveBeenCalledOnce();
    expect(shutdownAt).toHaveBeenCalledOnce();
    expect(alivePids.has(oldPid)).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(proxy.getStatus().state).toBe('running');
    await proxy.stop();
  });

  it('does not drain or stop on lease failure so caller can run normal drain, and cleans up expired handoffs', async () => {
    await proxy.start();
    const drainSpy = vi.fn(async () => ({ drained: true, lastEventId: null }));
    handoff.mockRejectedValueOnce(new Error('404 not found'));
    expect(await proxy.handoff(drainSpy)).toEqual({ handedOff: false, drained: false });
    expect(drainSpy).not.toHaveBeenCalled();
    expect(shutdown).not.toHaveBeenCalled();
    await proxy.stop();
    expect(shutdown).toHaveBeenCalledOnce();

    // Expired handoff on startup must not be adopted.
    const expiredPid = 7777;
    alivePids.add(expiredPid);
    consumedHandoff = {
      state: {
        port: settings.proxy.port,
        pid: expiredPid,
        binaryHash,
        envHash: 'e'.repeat(64),
        handoffToken: 't'.repeat(64),
        lastEventId: 'old-1',
        expiresAt: new Date(Date.now() - 10_000).toISOString(),
      },
      expired: true,
    };

    await proxy.start();
    expect(claim).not.toHaveBeenCalled();
    expect(shutdownAt).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledTimes(2);
    await proxy.stop();
  });
});
