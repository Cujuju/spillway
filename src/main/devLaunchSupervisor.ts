// Supervises dev-launcher handoff HTTP server, child cleanup, and stale splash profile pruning. Pure erasable TS.
import { spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { QUIT_DEADLINE_MS } from './activityShutdown.ts';

const HANDOFF_TOKEN_BYTES = 32;
/** Covers the app's own quit deadline, plus its exit, before a handoff fails or a signal escalates to a hard kill. */
export const DEV_SHUTDOWN_GRACE_MS = QUIT_DEADLINE_MS + 2_000;
/** Caps devSplash lifetime after electron-vite starts if the app never sends /splash-shown. */
export const DEV_SPLASH_MAX_AFTER_VITE_MS = 30_000;
/** Prefix for per-launch devSplash Chromium profiles under tmpdir. */
export const DEV_SPLASH_DIR_PREFIX = 'spillway-dev-splash-';
/** Prune abandoned splash profiles older than this without touching concurrent dev runs. */
export const STALE_SPLASH_DIR_AGE_MS = 60 * 60_000;

export interface HandoffServer {
  url: string;
  token: string;
  close(): void;
}

export interface ProcessHandle {
  pid?: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

function tokenMatches(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const actual = Buffer.from(header.slice('Bearer '.length), 'utf8');
  const target = Buffer.from(expected, 'utf8');
  return actual.length === target.length && timingSafeEqual(actual, target);
}

/** Loopback handoff server so Electron (spawned by electron-vite without IPC) can close devSplash and query its handle. */
export async function startHandoffServer(
  getWindowId: () => string | undefined,
  onSplashShown: () => void,
): Promise<HandoffServer> {
  const token = randomBytes(HANDOFF_TOKEN_BYTES).toString('hex');
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!tokenMatches(req.headers.authorization, token)) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === 'GET' && req.url === '/window') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: getWindowId() ?? null }));
      return;
    }
    if (req.method === 'POST' && req.url === '/splash-shown') {
      res.writeHead(204).end();
      onSplashShown();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('dev-launch handoff server did not bind a TCP port');
  let closed = false;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    token,
    close: () => {
      if (closed) return;
      closed = true;
      server.close();
    },
  };
}

export function isProcessAlive(child: ProcessHandle | null): child is ProcessHandle {
  return Boolean(child && child.exitCode === null && child.signalCode === null);
}

/** Force-terminates a live child (and its subtree on Windows). Use for helper/build children or after graceful timeout. */
export function forceTerminateChild(child: ProcessHandle | null, platform: NodeJS.Platform = process.platform): void {
  if (!isProcessAlive(child)) return;
  if (platform === 'win32' && child.pid) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    child.kill('SIGTERM');
  }
}

/** Removes abandoned `spillway-dev-splash-*` temp dirs older than `maxAgeMs`, preserving active launches. */
export function pruneStaleSplashDirs(tempRoot: string, now = Date.now(), maxAgeMs = STALE_SPLASH_DIR_AGE_MS): void {
  let entries: string[];
  try {
    entries = readdirSync(tempRoot);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(DEV_SPLASH_DIR_PREFIX)) continue;
    const full = path.join(tempRoot, name);
    try {
      const st = statSync(full);
      if (st.isDirectory() && now - st.mtimeMs >= maxAgeMs) {
        rmSync(full, { recursive: true, force: true });
      }
    } catch {
      // Locked or already removed; skip.
    }
  }
}

export interface ShutdownControllerOptions {
  getSplash: () => ChildProcess | ProcessHandle | null;
  getBuildChild: () => ChildProcess | ProcessHandle | null;
  getElectronVite: () => ChildProcess | ProcessHandle | null;
  closeHandoff: () => void;
  cleanupSplashDir: () => void;
  exit: (code: number) => void;
  forceKill?: (child: ProcessHandle | null) => void;
  graceMs?: number;
  platform?: NodeJS.Platform;
}

/** Loopback regex for dev-control.json endpoints. */
const DEV_CONTROL_URL_RE = /^http:\/\/127\.0\.0\.1:\d+$/;
const DEV_CONTROL_POLL_MS = 100;
const DEV_CONTROL_REQUEST_TIMEOUT_MS = 5_000;
const DEV_APP_NAME = 'Spillway Dev';

/** Default Electron `userData` directory for the unpackaged dev build. */
export function defaultDevUserDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', DEV_APP_NAME);
  if (platform === 'win32') return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), DEV_APP_NAME);
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), DEV_APP_NAME);
}

function isDevPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

export type DevHandoffExitResult = 'none' | 'exited' | 'timeout';

/**
 * Asks a running Spillway Dev instance (registered in `dev-control.json`) to hand off its proxy
 * and exit so a replacement dev instance can adopt the unchanged proxy without downtime.
 */
export async function requestDevHandoffExit(
  controlFile: string,
  options: { timeoutMs?: number; checkAlive?: (pid: number) => boolean } = {},
): Promise<DevHandoffExitResult> {
  const timeoutMs = options.timeoutMs ?? DEV_SHUTDOWN_GRACE_MS;
  const checkAlive = options.checkAlive ?? isDevPidAlive;
  let parsed: { url?: unknown; pid?: unknown; token?: unknown };
  try {
    parsed = JSON.parse(readFileSync(controlFile, 'utf8')) as { url?: unknown; pid?: unknown; token?: unknown };
  } catch {
    return 'none';
  }
  if (
    typeof parsed.url !== 'string' || !DEV_CONTROL_URL_RE.test(parsed.url) ||
    typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0 ||
    typeof parsed.token !== 'string' || !parsed.token
  ) {
    return 'none';
  }
  if (!checkAlive(parsed.pid)) return 'none';

  try {
    const res = await fetch(`${parsed.url}/handoff-quit`, {
      method: 'POST',
      headers: { authorization: `Bearer ${parsed.token}` },
      signal: AbortSignal.timeout(DEV_CONTROL_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return 'timeout';
  } catch {
    return 'timeout';
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!checkAlive(parsed.pid)) return 'exited';
    await new Promise((r) => setTimeout(r, DEV_CONTROL_POLL_MS));
  }
  return checkAlive(parsed.pid) ? 'timeout' : 'exited';
}

/** Kills build steps immediately on signal, but lets electron-vite shut Electron down cleanly until `graceMs`. */
export function createShutdownController(options: ShutdownControllerOptions): {
  closeSplash: () => void;
  onSignal: (signal: 'SIGINT' | 'SIGTERM') => void;
  onExit: (code: number) => void;
} {
  const forceKill = options.forceKill ?? ((c) => forceTerminateChild(c, options.platform));
  const graceMs = options.graceMs ?? DEV_SHUTDOWN_GRACE_MS;
  const platform = options.platform ?? process.platform;
  let forceTimer: ReturnType<typeof setTimeout> | null = null;
  let finished = false;
  let shuttingDown = false;

  const clearForceTimer = (): void => {
    if (forceTimer !== null) {
      clearTimeout(forceTimer);
      forceTimer = null;
    }
  };

  const closeSplash = (): void => {
    options.closeHandoff();
    forceKill(options.getSplash());
  };

  const finish = (code: number): void => {
    if (finished) return;
    finished = true;
    clearForceTimer();
    closeSplash();
    forceKill(options.getBuildChild());
    options.cleanupSplashDir();
    options.exit(code);
  };

  const onSignal = (signal: 'SIGINT' | 'SIGTERM'): void => {
    const code = signal === 'SIGINT' ? 130 : 143;
    const vite = options.getElectronVite();
    if (!isProcessAlive(vite)) {
      finish(code);
      return;
    }
    if (shuttingDown) {
      // Second signal escalates immediately instead of waiting out the grace window.
      forceKill(vite);
      finish(code);
      return;
    }
    shuttingDown = true;
    closeSplash();
    forceKill(options.getBuildChild());
    // On POSIX (or Windows SIGTERM), ask electron-vite to forward shutdown to Electron cleanly.
    if (platform !== 'win32' || signal === 'SIGTERM') {
      try { vite.kill(signal); } catch { /* Already exited. */ }
    }
    forceTimer = setTimeout(() => {
      forceTimer = null;
      forceKill(options.getElectronVite());
      finish(code);
    }, graceMs);
    forceTimer.unref?.();
  };

  return { closeSplash, onSignal, onExit: finish };
}
