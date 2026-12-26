import { mkdirSync, mkdtempSync, rmSync, utimesSync, existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QUIT_DEADLINE_MS } from './activityShutdown';
import {
  createShutdownController,
  DEV_SHUTDOWN_GRACE_MS,
  DEV_SPLASH_DIR_PREFIX,
  pruneStaleSplashDirs,
  requestDevHandoffExit,
  startHandoffServer,
  type ProcessHandle,
} from './devLaunchSupervisor';

function fakeProcess(): ProcessHandle & { killMock: ReturnType<typeof vi.fn> } {
  const killMock = vi.fn().mockReturnValue(true);
  return {
    pid: 1234,
    exitCode: null,
    signalCode: null,
    kill: killMock as unknown as ProcessHandle['kill'],
    killMock,
  };
}

describe('startHandoffServer', () => {
  it('enforces bearer auth and serves /window and /splash-shown', async () => {
    let windowId: string | undefined;
    const onShown = vi.fn();
    const server = await startHandoffServer(() => windowId, onShown);
    try {
      const unauth = await fetch(`${server.url}/window`);
      expect(unauth.status).toBe(401);

      const wrong = await fetch(`${server.url}/window`, { headers: { authorization: 'Bearer wrong' } });
      expect(wrong.status).toBe(401);

      const auth = { authorization: `Bearer ${server.token}` };
      const initial = await fetch(`${server.url}/window`, { headers: auth });
      expect(initial.status).toBe(200);
      expect(await initial.json()).toEqual({ id: null });

      windowId = 'window:42:0';
      const updated = await fetch(`${server.url}/window`, { headers: auth });
      expect(await updated.json()).toEqual({ id: 'window:42:0' });

      const notFound = await fetch(`${server.url}/other`, { headers: auth });
      expect(notFound.status).toBe(404);

      const shown = await fetch(`${server.url}/splash-shown`, { method: 'POST', headers: auth });
      expect(shown.status).toBe(204);
      expect(onShown).toHaveBeenCalledOnce();
    } finally {
      server.close();
    }
  });
});

describe('createShutdownController', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('kills build child and exits immediately on signal before electron-vite starts', () => {
    const splash = fakeProcess();
    const build = fakeProcess();
    const forceKill = vi.fn();
    const exit = vi.fn();
    const closeHandoff = vi.fn();
    const cleanupSplashDir = vi.fn();

    const ctrl = createShutdownController({
      getSplash: () => splash,
      getBuildChild: () => build,
      getElectronVite: () => null,
      closeHandoff,
      cleanupSplashDir,
      exit,
      forceKill,
      platform: 'win32',
    });

    ctrl.onSignal('SIGINT');
    expect(closeHandoff).toHaveBeenCalledOnce();
    expect(forceKill).toHaveBeenCalledWith(splash);
    expect(forceKill).toHaveBeenCalledWith(build);
    expect(cleanupSplashDir).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(130);
  });

  it('lets electron-vite shut down gracefully on first signal and escalates only after grace timeout', () => {
    const splash = fakeProcess();
    const vite = fakeProcess();
    const forceKill = vi.fn();
    const exit = vi.fn();

    const ctrl = createShutdownController({
      getSplash: () => splash,
      getBuildChild: () => null,
      getElectronVite: () => vite,
      closeHandoff: vi.fn(),
      cleanupSplashDir: vi.fn(),
      exit,
      forceKill,
      platform: 'win32',
    });

    // First Ctrl+C on Windows does not force-kill electron-vite; Electron gets to run before-quit.
    ctrl.onSignal('SIGINT');
    expect(forceKill).toHaveBeenCalledWith(splash);
    expect(forceKill).not.toHaveBeenCalledWith(vite);
    expect(exit).not.toHaveBeenCalled();

    // If electron-vite exits cleanly within the grace period, no force-kill happens.
    vite.exitCode = 0;
    ctrl.onExit(0);
    expect(exit).toHaveBeenCalledWith(0);
    vi.advanceTimersByTime(DEV_SHUTDOWN_GRACE_MS);
    expect(forceKill).not.toHaveBeenCalledWith(vite);
  });

  it('force-kills electron-vite if it hangs past the shutdown grace period or receives a second signal', () => {
    const vite = fakeProcess();
    const forceKill = vi.fn();
    const exit = vi.fn();

    const ctrl = createShutdownController({
      getSplash: () => null,
      getBuildChild: () => null,
      getElectronVite: () => vite,
      closeHandoff: vi.fn(),
      cleanupSplashDir: vi.fn(),
      exit,
      forceKill,
      platform: 'linux',
    });

    ctrl.onSignal('SIGTERM');
    expect(vite.killMock).toHaveBeenCalledWith('SIGTERM');
    expect(forceKill).not.toHaveBeenCalledWith(vite);
    expect(exit).not.toHaveBeenCalled();

    vi.advanceTimersByTime(DEV_SHUTDOWN_GRACE_MS);
    expect(forceKill).toHaveBeenCalledWith(vite);
    expect(exit).toHaveBeenCalledWith(143);
  });
});

describe('pruneStaleSplashDirs', () => {
  it('removes only stale splash dirs and preserves recent or unrelated dirs', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'spillway-prune-test-'));
    try {
      const stale = path.join(root, `${DEV_SPLASH_DIR_PREFIX}stale`);
      const fresh = path.join(root, `${DEV_SPLASH_DIR_PREFIX}fresh`);
      const other = path.join(root, 'unrelated-dir');
      mkdirSync(stale);
      mkdirSync(fresh);
      mkdirSync(other);
      const oldTime = new Date(Date.now() - 2 * 60 * 60_000);
      utimesSync(stale, oldTime, oldTime);
      utimesSync(other, oldTime, oldTime);

      pruneStaleSplashDirs(root);
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(fresh)).toBe(true);
      expect(existsSync(other)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('dev-launcher proxy handoff', () => {
  it.each([20_000, QUIT_DEADLINE_MS])('waits for an instance that takes %i ms to quit', async (quitMs) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'spillway-dev-ctrl-'));
    const controlFile = path.join(dir, 'dev-control.json');
    writeFileSync(controlFile, JSON.stringify({ url: 'http://127.0.0.1:1', pid: 4242, token: 'secret-token' }));
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    try {
      const quitAt = Date.now() + quitMs;
      const result = requestDevHandoffExit(controlFile, { checkAlive: () => Date.now() < quitAt });
      await vi.advanceTimersByTimeAsync(quitMs + 1_000);
      expect(await result).toBe('exited');
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requests authenticated /handoff-quit and waits for the previous dev Electron PID to exit', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'spillway-dev-ctrl-'));
    let alive = true;
    let receivedAuth = '';
    const srv = createServer((req, res) => {
      receivedAuth = req.headers.authorization ?? '';
      if (req.method === 'POST' && req.url === '/handoff-quit' && receivedAuth === 'Bearer secret-token') {
        res.writeHead(204).end();
        setTimeout(() => { alive = false; }, 20);
        return;
      }
      res.writeHead(401).end();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
    const controlFile = path.join(dir, 'dev-control.json');
    writeFileSync(controlFile, JSON.stringify({ url: `http://127.0.0.1:${addr.port}`, pid: 4242, token: 'secret-token' }));

    try {
      const handedOff = await requestDevHandoffExit(controlFile, { timeoutMs: 2_000, checkAlive: () => alive });
      expect(handedOff).toBe('exited');
      expect(receivedAuth).toBe('Bearer secret-token');
      expect(alive).toBe(false);

      // Timeout when running instance refuses to exit.
      expect(await requestDevHandoffExit(controlFile, { timeoutMs: 50, checkAlive: () => true })).toBe('timeout');

      // Missing control file returns 'none' cleanly.
      expect(await requestDevHandoffExit(path.join(dir, 'missing.json'))).toBe('none');
    } finally {
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
