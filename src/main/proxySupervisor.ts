import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, renameSync, type WriteStream } from 'node:fs';
import path from 'node:path';
import { parseBuildInfo, type BuildInfo } from '@shared/buildInfo';
import { proxyConfigChanged, proxyRestartNeeded, type AppSettings } from '@shared/settings';
import type { LogLine, ProxyStatus } from '@shared/types';
import { activityStorage, appPaths, resolveProxyExecutable } from './paths';
import { hostRuntime } from './runtime';
import { captureJournalKey, newSupervisorPassword, portInUse, SUPERVISOR_PASSWORD_ENV, watchUserConfig } from './proxyLaunch';
import { ProxyConfigApplication } from './proxyConfigApplication';
import { computeStartupEnvHash, consumeProxyHandoff, DEV_HANDOFF_GRACE_MS, HANDOFF_GRACE_MS, writeProxyHandoff, type ConsumedProxyHandoff } from './proxyHandoff';
import { ProxyLogTailer } from './proxyLogTailer';
import { createAdoptedProxy, createSpawnedProxy, isPidAlive, killPid, waitForPidExit, type LiveProxy } from './proxyProcess';
import { pruneProxyRuntime, stageProxyBinary } from './proxyRuntime';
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const exitsWithin = (exited: Promise<void>, ms: number) => Promise.race([exited.then(() => true), sleep(ms).then(() => false)]);

/** Launch switch: use the proxy already at this endpoint (e.g. `scripts/demo`). The app never starts or stops it; it authenticates with the stable management key. */
const ATTACH_SWITCH = 'proxy-endpoint';
const attachEndpoint = () => hostRuntime().cliSwitch(ATTACH_SWITCH);

type StartOptions = { throwOnConfigError?: boolean };
export type HandoffDrainCallback = () => Promise<{ drained: boolean; lastEventId: string | null }>;

function rotateFile(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  if (existsSync(file)) {
    try { renameSync(file, file.replace(/\.log$/, '.prev.log')); } catch { /* Best-effort rotation. */ }
  }
}

class ProxySupervisor extends EventEmitter {
  private live: LiveProxy | null = null;
  private spawning: ChildProcess | null = null;
  private stopping = false;
  /** Counts stop() calls, so a start or restart that one overtook gives up. */
  private stops = 0;
  private launching: Promise<void> | null = null;
  private handingOff = false;
  private readonly crashWindow = new CrashWindow({
    maxAttempts: MAX_CRASH_RESTARTS, windowMs: CRASH_WINDOW_MS, backoffBaseMs: RESTART_BACKOFF_BASE_MS,
  });
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly stdoutTailer = new ProxyLogTailer();
  private readonly stderrTailer = new ProxyLogTailer();
  private appLogFile: WriteStream | null = null;
  private userConfigWatcher: (() => void) | null = null;
  private readonly configApplication = new ProxyConfigApplication({
    isLive: () => this.attached || ((this.live !== null || this.spawning !== null) && !this.stopping && !this.handingOff),
    getInstance: () => this.live ?? this.spawning,
    getLastError: () => this.status.lastError,
    setStatus: (patch) => this.setStatus(patch),
    log: (message) => this.log('app', message),
  });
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
    return this.configApplication.apply();
  }

  holdConfig<T>(run: () => Promise<T>): Promise<T> {
    return this.configApplication.hold(run);
  }

  /** True when the proxy was started elsewhere (`--proxy-endpoint`): the app never stops it, so its event stream doesn't end on quit. */
  get attached(): boolean {
    return attachEndpoint() !== null;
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
      if (stream === 'app') this.appLogFile?.write(`${line.at} app ${line.text}\n`);
      this.emit('log', line);
    }
  }

  private openAppLogFile(rotate: boolean): void {
    this.appLogFile?.end();
    const file = appPaths.proxyAppLogFile;
    if (rotate) rotateFile(file);
    else mkdirSync(path.dirname(file), { recursive: true });
    this.appLogFile = createWriteStream(file, { flags: rotate ? 'w' : 'a' });
    this.appLogFile.on('error', (error) => console.error('[proxy] could not write supervisor log:', error));
  }

  /** Opens fresh append-mode stdout/stderr log files per proxy lifetime, keeping previous logs for diagnosis. */
  private openFreshLogFiles(): { stdoutFd: number; stderrFd: number } {
    this.stopLogTailers();
    rotateFile(appPaths.proxyLogFile);
    rotateFile(appPaths.proxyErrLogFile);
    this.openAppLogFile(true);
    const stdoutFd = openSync(appPaths.proxyLogFile, 'a');
    try {
      return { stdoutFd, stderrFd: openSync(appPaths.proxyErrLogFile, 'a') };
    } catch (error) {
      try { closeSync(stdoutFd); } catch { /* Already closed. */ }
      throw error;
    }
  }

  private startLogTailers(fromStart: boolean): void {
    this.stdoutTailer.start(appPaths.proxyLogFile, { fromStart, onChunk: (chunk) => this.log('stdout', chunk) });
    this.stderrTailer.start(appPaths.proxyErrLogFile, { fromStart, onChunk: (chunk) => this.log('stderr', chunk) });
  }

  private stopLogTailers(): void {
    this.stdoutTailer.poll();
    this.stderrTailer.poll();
    this.stdoutTailer.stop();
    this.stderrTailer.stop();
  }

  isRunning(): boolean {
    return this.status.state === 'running';
  }

  async start(options: StartOptions = {}): Promise<void> {
    this.cancelRestart();
    const externalEndpoint = attachEndpoint();
    if (externalEndpoint) return this.attach(externalEndpoint);
    if (this.live || this.spawning) return;
    this.stopping = false;
    this.handingOff = false;
    const stops = this.stops;
    // An overtaken start may still hold a claimed proxy and its port; let it give up first.
    const launching = (this.launching ?? Promise.resolve()).catch(() => {}).then(() => this.launch(stops, options));
    this.launching = launching;
    try { await launching; }
    finally { if (this.launching === launching) this.launching = null; }
  }

  private async launch(stops: number, { throwOnConfigError }: StartOptions): Promise<void> {
    const superseded = () => this.stops !== stops || this.live !== null || this.spawning !== null;
    if (superseded()) return;
    const settings = getSettings();
    const exe = resolveProxyExecutable(settings.proxy.executablePath);
    const port = settings.proxy.port;
    const endpoint = `http://127.0.0.1:${port}`;
    if (!exe) {
      this.setStatus({ state: 'missing-binary', executablePath: null, port, endpoint, lastError: 'Proxy executable not found' });
      return;
    }

    const [pathResult, staged] = await Promise.all([
      userPath(),
      stageProxyBinary(exe, appPaths.proxyRuntimeDir).catch((error) => {
        const message = `Could not stage proxy binary: ${error instanceof Error ? error.message : String(error)}`;
        this.log('app', message);
        this.setStatus({ state: 'crashed', executablePath: exe, port, endpoint, lastError: message, pid: null, startedAt: null, build: null });
        return null;
      }),
    ]);
    if (!staged || superseded()) return;
    if (pathResult.error) this.log('app', `using the inherited PATH; could not read the current one: ${pathResult.error}`);

    const secrets = getSecrets();
    const captureKey = captureJournalKey(secrets.databaseKey);
    const envHash = computeStartupEnvHash({
      path: pathResult.value,
      captureDir: appPaths.captureDir,
      captureKey,
      configFile: appPaths.proxyConfigFile,
      proxyDir: appPaths.proxyDir,
      port,
      allowLan: settings.proxy.allowLan,
    });

    const consumed = consumeProxyHandoff(appPaths.proxyHandoffFile, secrets.databaseKey);
    if (consumed) {
      const adopted = await this.tryAdoptHandoff(consumed, { exe, port, endpoint, binaryHash: staged.binaryHash, envHash, stops, throwOnConfigError });
      if (adopted) return;
      if (superseded()) return;
    }

    const inUse = await portInUse(port, settings.proxy.allowLan);
    if (superseded()) return;
    if (inUse) {
      const lastError = `Port ${port} is already in use by another program`;
      this.log('app', lastError);
      this.setStatus({ state: 'port-busy', executablePath: exe, port, endpoint, lastError, pid: null, startedAt: null });
      return;
    }

    try { this.configApplication.applyOnce(); }
    catch (error) {
      this.setStatus({ state: 'crashed', executablePath: exe, port, endpoint, lastError: this.configApplication.logError(error), pid: null, startedAt: null, build: null });
      if (throwOnConfigError) throw error;
      return;
    }
    this.ensureUserConfigWatcher();

    const password = newSupervisorPassword();
    management.configure(endpoint, password);
    let fds: { stdoutFd: number; stderrFd: number };
    try {
      activityStorage().verifyActive();
      fds = this.openFreshLogFiles();
    } catch (error) {
      this.setStatus({ state: 'crashed', lastError: String(error) });
      return;
    }
    this.setStatus({ state: 'starting', executablePath: exe, port, endpoint, lastError: null, pid: null, startedAt: null, build: null });
    this.log('app', `starting ${staged.stagedPath} on port ${port}`);

    // Detached with file-backed stdout/stderr so Electron exit never triggers SIGPIPE/EPIPE; -parent-pid keeps crash protection.
    let child: ChildProcess;
    try {
      child = spawn(staged.stagedPath, ['-config', appPaths.proxyConfigFile, '-parent-pid', String(process.pid)], {
        cwd: appPaths.proxyDir,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', fds.stdoutFd, fds.stderrFd],
        env: { ...withPath(process.env, pathResult.value), [SUPERVISOR_PASSWORD_ENV]: password, SPILLWAY_CAPTURE_DIR: appPaths.captureDir, SPILLWAY_CAPTURE_KEY: captureKey },
      });
    } finally {
      try { closeSync(fds.stdoutFd); } catch { /* Already closed. */ }
      try { closeSync(fds.stderrFd); } catch { /* Already closed. */ }
    }
    child.unref?.();
    this.spawning = child;
    const live = child.pid !== undefined ? createSpawnedProxy(child, child.pid, staged.binaryHash, envHash) : null;
    if (live) {
      this.live = live;
      this.spawning = null;
    }
    this.startLogTailers(true);

    child.on('error', (err) => {
      if (this.live !== live && this.spawning !== child) return;
      if (child.pid === undefined) {
        this.spawning = null;
        this.live = null;
        this.stopLogTailers();
        this.log('app', `spawn failed: ${err.message}`);
        this.setStatus({ state: 'crashed', lastError: err.message, pid: null, startedAt: null, build: null });
      } else {
        this.log('app', `proxy error: ${err.message}`);
        this.setStatus({ lastError: err.message });
      }
    });
    child.on('exit', (code, signal) => this.onExit(live ?? child, code, signal));
    this.setStatus({ pid: child.pid ?? null });

    const current = live ?? child;
    // A proxy being stopped or handed off can still answer.
    const active = () => this.stops === stops && !this.handingOff && (this.live ?? this.spawning) === current;
    const build = await this.waitReady(active);
    if (build && active()) {
      pruneProxyRuntime(staged.binaryHash, appPaths.proxyRuntimeDir);
      this.markReady(build, null);
    } else if (active()) {
      void this.adoptWhenReady(current, staged.binaryHash);
    }
  }

  private ensureUserConfigWatcher(): void {
    this.userConfigWatcher ??= watchUserConfig(() => {
      if (this.live) void this.applyConfig().catch(() => {});
    });
  }

  private async tryAdoptHandoff(
    consumed: ConsumedProxyHandoff,
    target: { exe: string; port: number; endpoint: string; binaryHash: string; envHash: string; stops: number; throwOnConfigError?: boolean },
  ): Promise<boolean> {
    const { state, expired } = consumed;
    const alive = isPidAlive(state.pid);
    const matches = !expired && alive && state.port === target.port && state.binaryHash === target.binaryHash && state.envHash === target.envHash;

    if (matches) {
      const password = newSupervisorPassword();
      let claimed: { build: BuildInfo | null; parentPid: number } | null = null;
      try {
        claimed = await management.claim(target.endpoint, {
          handoffToken: state.handoffToken,
          supervisorPassword: password,
          parentPid: process.pid,
        });
      } catch (error) {
        this.log('app', `handoff claim failed (${error instanceof Error ? error.message : String(error)}); replacing proxy`);
      }

      if (claimed) {
        management.configure(target.endpoint, password);
        const build = claimed.build ?? await management.ping() ?? parseBuildInfo(null, null, null);
        // If stop() raced while the claim was in flight, immediately stop using the newly claimed password.
        if (this.stops !== target.stops) {
          await management.shutdownAt(target.endpoint, password);
          if (!(await waitForPidExit(state.pid, GRACEFUL_STOP_MS))) {
            killPid(state.pid, 'SIGKILL');
            await waitForPidExit(state.pid, KILL_EXIT_WAIT_MS);
          }
          return false;
        }
        const adopted = createAdoptedProxy(state.pid, state.binaryHash, state.envHash, () => {
          this.onExit(adopted, null, null);
        });
        this.live = adopted;
        this.ensureUserConfigWatcher();
        try {
          activityStorage().verifyActive();
          this.openAppLogFile(false);
          this.startLogTailers(false);
        } catch (error) {
          this.log('app', `could not tail proxy logs: ${error instanceof Error ? error.message : String(error)}`);
        }
        let configFailure: unknown = null;
        try { this.configApplication.applyOnce(); }
        catch (error) {
          configFailure = error;
          this.setStatus({ lastError: this.configApplication.logError(error) });
        }
        this.setStatus({
          executablePath: target.exe,
          port: target.port,
          endpoint: target.endpoint,
          pid: state.pid,
          lastError: configFailure ? this.status.lastError : this.configApplication.error,
        });
        pruneProxyRuntime(target.binaryHash, appPaths.proxyRuntimeDir);
        this.log('app', `adopted running proxy pid ${state.pid} on port ${target.port}`);
        this.markReady(build, state.lastEventId);
        if (configFailure && target.throwOnConfigError) throw configFailure;
        return true;
      }
    } else if (alive) {
      const reason = expired ? 'lease expired' : state.binaryHash !== target.binaryHash ? 'proxy binary updated' : 'proxy environment changed';
      this.log('app', `replacing handed-off proxy pid ${state.pid} (${reason})`);
    }

    if (alive) await this.stopHandedOffProxy(consumed);
    return false;
  }

  /** Gracefully stops an incompatible or failed-claim handed-off proxy before spawning a replacement. */
  private async stopHandedOffProxy(consumed: ConsumedProxyHandoff): Promise<void> {
    const { state, expired } = consumed;
    const oldEndpoint = `http://127.0.0.1:${state.port}`;
    let accepted = false;
    if (!expired) {
      const tempPassword = newSupervisorPassword();
      try {
        await management.claim(oldEndpoint, { handoffToken: state.handoffToken, supervisorPassword: tempPassword, parentPid: process.pid });
        accepted = await management.shutdownAt(oldEndpoint, tempPassword);
      } catch { /* Fall back to stable management key below. */ }
    }
    if (!accepted) {
      const managementKey = getSecrets().managementKey;
      if (managementKey) accepted = await management.shutdownAt(oldEndpoint, managementKey);
    }
    this.log('app', `stopping handed-off proxy pid ${state.pid} (graceful request ${accepted ? 'accepted' : 'unavailable'})`);
    if (await waitForPidExit(state.pid, GRACEFUL_STOP_MS)) return;
    this.log('app', `handed-off proxy pid ${state.pid} did not exit in time; killing`);
    killPid(state.pid, 'SIGKILL');
    await waitForPidExit(state.pid, KILL_EXIT_WAIT_MS);
  }

  /** A live proxy that missed the startup window (a slow disk, Rosetta translating it) still becomes `running` once it answers. */
  private async adoptWhenReady(current: LiveProxy | ChildProcess, binaryHash: string): Promise<void> {
    while ((this.live ?? this.spawning) === current && !this.stopping && !this.handingOff) {
      const build = await management.ping();
      if (build) {
        if ((this.live ?? this.spawning) !== current || this.stopping || this.handingOff) return;
        this.log('app', 'proxy answered after the startup window');
        this.setStatus({ lastError: this.configApplication.error });
        pruneProxyRuntime(binaryHash, appPaths.proxyRuntimeDir);
        this.markReady(build, null);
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
    if (build) this.markReady(build, null);
    else this.setStatus({ state: 'stopped', startedAt: null, build: null });
  }

  private markReady(build: BuildInfo, lastEventId: string | null): void {
    this.setStatus({ state: 'running', startedAt: new Date().toISOString(), build });
    this.emit('ready', lastEventId);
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
    this.setStatus({ lastError: this.configApplication.error ?? 'Proxy did not become ready' });
    return null;
  }

  private onExit(source: LiveProxy | ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.live !== source && this.spawning !== source) return;
    this.live?.stopMonitor();
    this.live = null;
    this.spawning = null;
    this.stopLogTailers();
    if (this.handingOff) return;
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
      if (!this.live && !this.spawning && !this.stopping && getSettings().proxy.restartOnCrash) void this.start();
    }, backoff);
  }

  private cancelRestart(): void {
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
  }

  /**
   * Acquires a handoff lease before draining activity; returns handedOff=false without stopping
   * the proxy if the lease fails so the caller can run the normal drain-and-stop path.
   */
  async handoff(drainBeforePersist?: HandoffDrainCallback): Promise<{ handedOff: boolean; drained: boolean }> {
    this.cancelRestart();
    if (this.attached) return { handedOff: false, drained: false };
    const live = this.live;
    if (!live || this.status.state !== 'running') return { handedOff: false, drained: false };

    const graceMs = hostRuntime().isPackaged() ? HANDOFF_GRACE_MS : DEV_HANDOFF_GRACE_MS;
    let lease: { handoffToken: string; graceMs: number; expiresAt: string };
    try {
      lease = await management.handoff(graceMs);
    } catch (error) {
      this.log('app', `proxy handoff lease failed (${error instanceof Error ? error.message : String(error)}); falling back to stop`);
      return { handedOff: false, drained: false };
    }

    this.handingOff = true;
    this.configApplication.reset();
    let drained = true;
    let lastEventId: string | null = null;
    if (drainBeforePersist) {
      const result = await drainBeforePersist();
      drained = result.drained;
      lastEventId = result.lastEventId;
    }

    try {
      writeProxyHandoff(appPaths.proxyHandoffFile, {
        port: this.status.port,
        pid: live.pid,
        binaryHash: live.binaryHash,
        envHash: live.envHash,
        handoffToken: lease.handoffToken,
        lastEventId,
        expiresAt: lease.expiresAt,
      }, getSecrets().databaseKey);
      live.stopMonitor();
      this.live = null;
      this.stopLogTailers();
      this.log('app', `handed off proxy pid ${live.pid} (lease expires ${lease.expiresAt})`);
      return { handedOff: true, drained };
    } catch (error) {
      this.handingOff = false;
      this.log('app', `could not write handoff file (${error instanceof Error ? error.message : String(error)}); stopping proxy`);
      await this.stop();
      return { handedOff: false, drained };
    }
  }

  async stop(): Promise<void> {
    this.cancelRestart();
    this.stopping = true;
    this.stops++;
    this.handingOff = false;
    this.configApplication.reset();
    const live = this.live;
    if (!live) {
      this.spawning = null;
      this.stopLogTailers();
      if (this.status.state !== 'missing-binary') this.setStatus({ state: 'stopped', lastError: null });
      return;
    }
    this.setStatus({ state: 'stopping' });
    const accepted = await management.shutdown();
    this.log('app', `stopping proxy (graceful request ${accepted ? 'accepted' : 'unavailable'})`);
    if (!accepted && this.live === live) {
      // The proxy shuts down cleanly on SIGTERM; Windows would kill it outright, so ask again until it listens.
      if (process.platform === 'win32') void this.retryShutdown(live);
      else live.kill('SIGTERM');
    }
    if (live.child === null) {
      if (await waitForPidExit(live.pid, GRACEFUL_STOP_MS)) {
        this.onExit(live, 0, null);
        return;
      }
      this.log('app', 'proxy did not exit in time; killing');
      const signalled = live.kill('SIGKILL');
      if (await waitForPidExit(live.pid, KILL_EXIT_WAIT_MS)) {
        this.onExit(live, null, 'SIGKILL');
        return;
      }
      const lastError = `Proxy (pid ${live.pid}) did not exit after ${signalled ? 'SIGKILL' : 'a failed kill'}`;
      this.log('app', lastError);
      this.setStatus({ lastError });
      return;
    }
    if (await exitsWithin(live.exited, GRACEFUL_STOP_MS) || this.live !== live) return;
    this.log('app', 'proxy did not exit in time; killing');
    const signalled = live.kill('SIGKILL');
    if (await exitsWithin(live.exited, KILL_EXIT_WAIT_MS) || this.live !== live) return;
    const lastError = `Proxy (pid ${live.pid}) did not exit after ${signalled ? 'SIGKILL' : 'a failed kill'}`;
    this.log('app', lastError);
    this.setStatus({ lastError });
  }

  private async retryShutdown(live: LiveProxy): Promise<void> {
    const deadline = Date.now() + GRACEFUL_STOP_MS;
    while (Date.now() < deadline) {
      await sleep(READY_POLL_MS);
      if (this.live !== live || await management.shutdown()) return;
    }
  }

  async restart(options?: StartOptions): Promise<void> {
    const stopped = this.stop();
    const stops = this.stops;
    await stopped;
    // A later stop wins, and a later restart starts the proxy itself.
    if (this.stops !== stops) return;
    this.crashWindow.reset();
    await this.start(options);
  }

  /** Brings a running or starting proxy in line with saved settings; a stopped one stays stopped. */
  async syncSettings(prev: AppSettings, next: AppSettings, options?: StartOptions): Promise<void> {
    const configChanged = proxyConfigChanged(prev, next);
    if (this.isRunning()) {
      if (proxyRestartNeeded(prev, next)) await this.restart(options);
      else if (configChanged) await this.applyConfig();
      return;
    }
    const starting = (this.launching ?? this.live) !== null && !this.stopping && !this.handingOff;
    // The proxy reads its config before it watches the file, so while it starts a rewrite could go unnoticed.
    if (starting && (configChanged || proxyRestartNeeded(prev, next))) await this.restart(options);
  }
}

export const proxy = new ProxySupervisor();
