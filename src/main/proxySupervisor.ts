import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { app } from 'electron';
import { createWriteStream, existsSync, renameSync, type FSWatcher, type WriteStream } from 'node:fs';
import type { BuildInfo } from '@shared/buildInfo';
import type { LogLine, ProxyStatus } from '@shared/types';
import { activityStorage, appPaths, resolveProxyExecutable } from './paths';
import { captureJournalKey, newSupervisorPassword, portInUse, SUPERVISOR_PASSWORD_ENV, watchUserConfig, writeProxyConfig } from './proxyLaunch';
import { getSecrets, getSettings } from './settingsStore';
import { management } from './managementClient';
import { LogBuffer } from './logBuffer';
import { CrashWindow } from './crashWindow';
import { userPath, withPath } from './userPath';

/** Proxy startup reads config, auth files and model catalogs; well under this on a normal machine. */
const READY_TIMEOUT_MS = 30_000;
const READY_POLL_MS = 250;
/** Time for the shutdown endpoint to flush auth and cooldown state before a hard kill. */
const GRACEFUL_STOP_MS = 8_000;
/** Assumption: an uncatchable kill is reported within milliseconds; longer means the OS can't end it (stuck in the kernel). */
const KILL_EXIT_WAIT_MS = 2_000;
/** Crash loop guard: give up after this many restarts inside the window below. */
const MAX_CRASH_RESTARTS = 5;
const CRASH_WINDOW_MS = 10 * 60_000;
const RESTART_BACKOFF_BASE_MS = 1_000;
/** Brief pauses let Windows readers close their handles while keeping live saves responsive. */
const CONFIG_RETRY_DELAY_MS = 50;
const MAX_CONFIG_RETRIES = 10;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const exitsWithin = (exited: Promise<void>, ms: number) => Promise.race([exited.then(() => true), sleep(ms).then(() => false)]);

/** Launch switch: use the proxy already at this endpoint (e.g. `scripts/demo`). The app never starts or stops it; it authenticates with the stable management key. */
const ATTACH_SWITCH = 'proxy-endpoint';
const attachEndpoint = app.commandLine.getSwitchValue(ATTACH_SWITCH) || null;

type ConfigApply = { child: ChildProcess | null; promise: Promise<void> };
type StartOptions = { throwOnConfigError?: boolean };

class ProxySupervisor extends EventEmitter {
  private proc: ChildProcess | null = null;
  private stopping = false;
  private readonly crashWindow = new CrashWindow({
    maxAttempts: MAX_CRASH_RESTARTS, windowMs: CRASH_WINDOW_MS, backoffBaseMs: RESTART_BACKOFF_BASE_MS,
  });
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private logFile: WriteStream | null = null;
  private userConfigWatcher: FSWatcher | null = null;
  private configApply: ConfigApply | null = null;
  private configError: string | null = null;
  readonly logs = new LogBuffer();
  private status: ProxyStatus = {
    state: 'stopped',
    pid: null,
    port: getSettings().proxy.port,
    startedAt: null,
    lastError: null,
    executablePath: null,
    endpoint: '',
    userConfigError: null,
    build: null,
  };

  /** Applies the current settings and overlay. Concurrent live calls share one retry window. */
  applyConfig(): Promise<void> {
    const child = this.proc;
    if (!this.attached && (!child || this.stopping)) return Promise.resolve();
    if (this.configApply?.child === child) return this.configApply.promise;
    const apply: ConfigApply = { child, promise: Promise.resolve().then(() => this.applyConfigWithRetry(apply)) };
    this.configApply = apply;
    return apply.promise;
  }

  private async applyConfigWithRetry(apply: ConfigApply): Promise<void> {
    try {
      for (let retries = 0; this.configApply === apply && this.proc === apply.child; retries++) {
        try { this.applyConfigOnce(); return; }
        catch (error) {
          const fsError = error as (NodeJS.ErrnoException & { dest?: string }) | null;
          if (retries === MAX_CONFIG_RETRIES || process.platform !== 'win32' ||
            fsError?.code !== 'EPERM' || fsError.syscall !== 'rename' || fsError.dest !== appPaths.proxyConfigFile) {
            this.configError = this.logConfigError(error);
            this.setStatus({ lastError: this.configError });
            throw error;
          }
        }
        await sleep(CONFIG_RETRY_DELAY_MS);
      }
      throw new Error('Proxy stopped before applying config');
    } finally {
      if (this.configApply === apply) this.configApply = null;
    }
  }

  private applyConfigOnce(): void {
    const userConfigError = writeProxyConfig();
    if (userConfigError) this.log('app', `config.user.yaml ignored: ${userConfigError}`);
    const lastError = this.status.lastError === this.configError ? null : this.status.lastError;
    this.configError = null;
    this.setStatus({ userConfigError, lastError });
  }

  private logConfigError(error: unknown): string {
    const message = `Could not write proxy config: ${error instanceof Error ? error.message : String(error)}`;
    this.log('app', message);
    return message;
  }

  /** True when the proxy was started elsewhere (`--proxy-endpoint`): the app never stops it, so its event stream doesn't end on quit. */
  get attached(): boolean {
    return attachEndpoint !== null;
  }

  getStatus(): ProxyStatus {
    return { ...this.status };
  }

  private setStatus(patch: Partial<ProxyStatus>): void {
    this.status = { ...this.status, ...patch };
    this.emit('status', this.getStatus());
  }

  private log(stream: LogLine['stream'], text: string): void {
    for (const line of this.logs.push(stream, text)) {
      this.logFile?.write(`${line.at} ${line.stream} ${line.text}
`);
      this.emit('log', line);
    }
  }

  /** One file per run: the previous run is kept as proxy.prev.log for crash diagnosis. */
  private rotateLogFile(): void {
    this.logFile?.end();
    const file = appPaths.proxyLogFile;
    if (existsSync(file)) renameSync(file, file.replace(/\.log$/, '.prev.log'));
    this.logFile = createWriteStream(file, { flags: 'w' });
    this.logFile.on('error', (error) => console.error('[proxy] could not write console log:', error));
  }

  isRunning(): boolean {
    return this.status.state === 'running';
  }

  async start({ throwOnConfigError }: StartOptions = {}): Promise<void> {
    this.cancelRestart();
    if (attachEndpoint) return this.attach(attachEndpoint);
    if (this.proc) return;
    const settings = getSettings();
    const exe = resolveProxyExecutable(settings.proxy.executablePath);
    const port = settings.proxy.port;
    const endpoint = `http://127.0.0.1:${port}`;
    if (!exe) {
      this.setStatus({ state: 'missing-binary', executablePath: null, port, endpoint, lastError: 'Proxy executable not found' });
      return;
    }
    this.stopping = false;
    const [inUse, path] = await Promise.all([portInUse(port, settings.proxy.allowLan), userPath()]);
    if (this.stopping || this.proc) return;
    if (path.error) this.log('app', `using the inherited PATH; could not read the current one: ${path.error}`);
    if (inUse) {
      // Not a crash: restarting cannot help until the other program exits or the port changes.
      const lastError = `Port ${port} is already in use by another program`;
      this.log('app', lastError);
      this.setStatus({ state: 'port-busy', executablePath: exe, port, endpoint, lastError, pid: null, startedAt: null });
      return;
    }
    try { this.applyConfigOnce(); }
    catch (error) {
      this.setStatus({ state: 'crashed', executablePath: exe, port, endpoint, lastError: this.logConfigError(error), pid: null, startedAt: null, build: null });
      if (throwOnConfigError) throw error;
      return;
    }
    // Saving config.user.yaml applies it live: the proxy reloads config.yaml when it changes.
    this.userConfigWatcher ??= watchUserConfig(() => {
      if (this.proc) void this.applyConfig().catch(() => {});
    });
    const password = newSupervisorPassword();
    management.configure(endpoint, password);
    try { activityStorage().verifyActive(); this.rotateLogFile(); }
    catch (error) {
      this.setStatus({ state: 'crashed', lastError: String(error) });
      return;
    }
    this.setStatus({ state: 'starting', executablePath: exe, port, endpoint, lastError: null, pid: null, startedAt: null, build: null });
    this.log('app', `starting ${exe} on port ${port}`);

    // -parent-pid makes the proxy exit if this app dies without stopping it.
    const child = spawn(exe, ['-config', appPaths.proxyConfigFile, '-parent-pid', String(process.pid)], {
      cwd: appPaths.proxyDir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...withPath(process.env, path.value), [SUPERVISOR_PASSWORD_ENV]: password, SPILLWAY_CAPTURE_DIR: appPaths.captureDir, SPILLWAY_CAPTURE_KEY: captureJournalKey(getSecrets().databaseKey) },
    });
    this.proc = child;
    child.stdout?.on('data', (d: Buffer) => this.log('stdout', d.toString('utf8')));
    child.stderr?.on('data', (d: Buffer) => this.log('stderr', d.toString('utf8')));
    child.on('error', (err) => {
      if (this.proc !== child) return;
      if (child.pid === undefined) {
        this.proc = null;
        this.log('app', `spawn failed: ${err.message}`);
        this.setStatus({ state: 'crashed', lastError: err.message, pid: null, startedAt: null, build: null });
      } else {
        this.log('app', `proxy error: ${err.message}`);
        this.setStatus({ lastError: err.message });
      }
    });
    child.on('exit', (code, signal) => this.onExit(child, code, signal));
    this.setStatus({ pid: child.pid ?? null });

    const build = await this.waitReady(() => this.proc === child);
    if (build) this.markReady(build);
    else if (this.proc === child) void this.adoptWhenReady(child);
  }

  /** A live proxy that missed the startup window (a slow disk, Rosetta translating it) still becomes `running` once it answers. */
  private async adoptWhenReady(child: ChildProcess): Promise<void> {
    while (this.proc === child && !this.stopping) {
      const build = await management.ping();
      if (build) {
        if (this.proc !== child || this.stopping) return;
        this.log('app', 'proxy answered after the startup window');
        this.setStatus({ lastError: this.configError });
        this.markReady(build);
        return;
      }
      await sleep(READY_POLL_MS);
    }
  }

  private async attach(endpoint: string): Promise<void> {
    if (this.status.state === 'starting' || this.isRunning()) return;
    const port = Number(new URL(endpoint).port);
    management.configure(endpoint, getSecrets().managementKey);
    this.setStatus({ state: 'starting', executablePath: null, port, endpoint, lastError: null, pid: null, startedAt: null, build: null });
    this.log('app', `using the proxy at ${endpoint}`);
    const build = await this.waitReady(() => this.status.state === 'starting');
    if (build) this.markReady(build);
    else this.setStatus({ state: 'stopped', startedAt: null, build: null });
  }

  private markReady(build: BuildInfo): void {
    this.setStatus({ state: 'running', startedAt: new Date().toISOString(), build });
    this.emit('ready');
  }

  /** The proxy's build once it answers; null if `current()` turns false or it times out first. */
  private async waitReady(current: () => boolean): Promise<BuildInfo | null> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (!current()) return null;
      const build = await management.ping();
      if (build) return build;
      await sleep(READY_POLL_MS);
    }
    this.log('app', `proxy did not answer within ${READY_TIMEOUT_MS / 1000}s`);
    this.setStatus({ lastError: this.configError ?? 'Proxy did not become ready' });
    return null;
  }

  private onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.proc !== child) return;
    this.proc = null;
    this.log('app', `proxy exited (code=${code}, signal=${signal})`);
    if (this.stopping) {
      this.setStatus({ state: 'stopped', pid: null, startedAt: null, build: null });
      return;
    }
    this.setStatus({ state: 'crashed', pid: null, startedAt: null, build: null, lastError: `Exited with code ${code ?? signal}` });
    this.emit('crashed', code);
    this.scheduleRestart();
  }

  private scheduleRestart(): void {
    if (!getSettings().proxy.restartOnCrash) return;
    const decision = this.crashWindow.record();
    if (decision.action === 'give-up') {
      this.log('app', `crashed ${decision.count} times in ${CRASH_WINDOW_MS / 60_000} min; not restarting`);
      return;
    }
    const backoff = decision.delayMs;
    this.log('app', `restarting in ${backoff} ms`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (!this.proc && !this.stopping && getSettings().proxy.restartOnCrash) void this.start();
    }, backoff);
  }

  private cancelRestart(): void {
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
  }

  async stop(): Promise<void> {
    this.cancelRestart();
    this.stopping = true;
    this.configApply = null;
    this.configError = null;
    const child = this.proc;
    if (!child) {
      if (this.status.state !== 'missing-binary') this.setStatus({ state: 'stopped', lastError: null });
      return;
    }
    this.setStatus({ state: 'stopping' });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    const accepted = await management.shutdown();
    this.log('app', `stopping proxy (graceful request ${accepted ? 'accepted' : 'unavailable'})`);
    if (await exitsWithin(exited, GRACEFUL_STOP_MS) || this.proc !== child) return;
    // Plain kill() is SIGTERM on macOS and Linux, which the proxy handles; SIGKILL can't be caught (TerminateProcess on Windows).
    this.log('app', 'proxy did not exit in time; killing');
    const signalled = child.kill('SIGKILL');
    if (await exitsWithin(exited, KILL_EXIT_WAIT_MS) || this.proc !== child) return;
    // Callers (Quit, Restart, update install) must not hang on a process the OS won't end.
    const lastError = `Proxy (pid ${child.pid}) did not exit after ${signalled ? 'SIGKILL' : 'a failed kill'}`;
    this.log('app', lastError);
    this.setStatus({ lastError });
  }

  async restart(options?: StartOptions): Promise<void> {
    await this.stop();
    this.crashWindow.reset();
    await this.start(options);
  }
}

export const proxy = new ProxySupervisor();
