import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEND } from '@shared/ipcChannels';
import { DEV_LAUNCH_ENV } from './devLaunch';
import type { SplashWindowOptions } from './splashWindow';

const opened: SplashWindowOptions[] = [];
const closed = vi.fn();
const writtenTimelines: Array<{ mode: string; done: Record<string, number | undefined> }> = [];
const env = vi.hoisted(() => ({
  ipc: new Map<string, (event: unknown) => void>(),
  throwOnOpen: false,
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/profile' },
  ipcMain: { on: (channel: string, handler: (event: unknown) => void) => env.ipc.set(channel, handler) },
}));
vi.mock('./paths', () => ({ shellIconPath: () => '/icon.png', splashDirPath: () => '/splash' }));
vi.mock('./splashTimeline.ts', () => ({
  writeSplashTimeline: (_dir: string, mode: string, done: Record<string, number | undefined>) => {
    writtenTimelines.push({ mode, done: { ...done } });
  },
}));
vi.mock('./splashWindow.ts', () => ({
  openSplashWindow: (options: SplashWindowOptions) => {
    if (env.throwOnOpen) throw new Error('window creation failed');
    opened.push(options);
    return {
      window: { on: () => {}, isDestroyed: () => false },
      progress: () => {},
      close: closed,
    };
  },
}));

const VALID_TOKEN = 'f'.repeat(64);
const fetchMock = vi.fn();

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  env.ipc.clear();
  env.throwOnOpen = false;
  opened.length = 0;
  closed.mockReset();
  writtenTimelines.length = 0;
  delete process.env[DEV_LAUNCH_ENV];
  fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({ id: null }) });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function fakeMainWindow() {
  const webContents = { id: 1 };
  return { webContents, isDestroyed: () => false };
}

describe('boot splash handoff', () => {
  it('releases devSplash via loopback POST once when app splash shows', async () => {
    process.env[DEV_LAUNCH_ENV] = JSON.stringify({
      start: 100,
      done: { proxy: 200 },
      splashWindowId: 'window:7:0',
      handoff: { url: 'http://127.0.0.1:43210', token: VALID_TOKEN },
    });
    const { closeSplashWindow, createSplashWindow } = await import('./bootSplash');
    createSplashWindow({ hidden: false });
    expect(opened).toHaveLength(1);
    expect(opened[0]!.replaces?.()).toBe('window:7:0');
    opened[0]!.onShown?.();
    closeSplashWindow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:43210/splash-shown', expect.objectContaining({
      method: 'POST',
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
    }));
  });

  it('queries /window when splashWindowId was not yet in DEV_LAUNCH_ENV', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'window:99:0' }) });
    process.env[DEV_LAUNCH_ENV] = JSON.stringify({
      start: 100,
      done: {},
      handoff: { url: 'http://127.0.0.1:43210', token: VALID_TOKEN },
    });
    const { createSplashWindow } = await import('./bootSplash');
    createSplashWindow({ hidden: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(opened[0]!.replaces?.()).toBe('window:99:0');
  });

  it('stays hidden when launched hidden unless a second launch requests show', async () => {
    const win = fakeMainWindow();
    const reveal = vi.fn();
    const boot = await import('./bootSplash');
    boot.createSplashWindow({ hidden: true });
    expect(opened).toHaveLength(0);
    boot.bindBootSplash({ mainWindow: () => win as never, revealMainWindow: reveal });
    expect(boot.keepHiddenAtBoot()).toBe(true);
    boot.requestShowAfterBoot();
    expect(boot.keepHiddenAtBoot()).toBe(false);
    env.ipc.get(SEND.appReady)!({ sender: win.webContents, senderFrame: { parent: null } });
    expect(reveal).toHaveBeenCalledOnce();
    expect(boot.isBootHandoffPending()).toBe(false);
  });

  it('settles a hidden boot via the grace timer without revealing', async () => {
    const win = fakeMainWindow();
    const reveal = vi.fn();
    const settled = vi.fn();
    const boot = await import('./bootSplash');
    void boot.whenBootHandoffSettled().then(settled);
    boot.createSplashWindow({ hidden: true });
    boot.bindBootSplash({ mainWindow: () => win as never, revealMainWindow: reveal });
    boot.markMainWindowReady();
    vi.advanceTimersByTime(10_000);
    await Promise.resolve();
    expect(reveal).not.toHaveBeenCalled();
    expect(settled).toHaveBeenCalledOnce();
    expect(boot.isBootHandoffPending()).toBe(false);
  });

  it('ignores app:ready from non-main renderers and subframes, then reveals and ignores later reloads', async () => {
    const win = fakeMainWindow();
    const reveal = vi.fn();
    const boot = await import('./bootSplash');
    const settled = vi.fn();
    void boot.whenBootHandoffSettled().then(settled);
    boot.createSplashWindow({ hidden: false });
    boot.bindBootSplash({ mainWindow: () => win as never, revealMainWindow: reveal });
    boot.finishSplashStep('app');
    boot.finishSplashStep('storage');
    boot.finishSplashStep('services');

    const handler = env.ipc.get(SEND.appReady)!;
    handler({ sender: { id: 99 }, senderFrame: { parent: null } });
    handler({ sender: win.webContents, senderFrame: { parent: {} } });
    expect(reveal).not.toHaveBeenCalled();
    expect(boot.isBootHandoffPending()).toBe(true);

    handler({ sender: win.webContents, senderFrame: { parent: null } });
    await Promise.resolve();
    expect(reveal).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledOnce();
    expect(boot.isBootHandoffPending()).toBe(false);
    expect(writtenTimelines).toHaveLength(1);
    expect(writtenTimelines[0]!.mode).toBe('app');

    // A later renderer reload sending app:ready or ready-to-show again must not re-reveal.
    handler({ sender: win.webContents, senderFrame: { parent: null } });
    boot.markMainWindowReady();
    expect(reveal).toHaveBeenCalledOnce();
  });

  it('reveals via grace timer when renderer never reports app:ready', async () => {
    const win = fakeMainWindow();
    const reveal = vi.fn();
    const boot = await import('./bootSplash');
    boot.createSplashWindow({ hidden: false });
    boot.bindBootSplash({ mainWindow: () => win as never, revealMainWindow: reveal });
    boot.markMainWindowReady();
    expect(reveal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000);
    expect(reveal).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
  });

  it('keeps splash visible if fuse fires before mainWindow exists, then reveals and settles once it paints', async () => {
    const win = fakeMainWindow();
    const reveal = vi.fn();
    const settled = vi.fn();
    const boot = await import('./bootSplash');
    void boot.whenBootHandoffSettled().then(settled);
    boot.createSplashWindow({ hidden: false });

    // Fuse fires while storage/secrets are still running (mainWindow not created yet).
    vi.advanceTimersByTime(30_000);
    await Promise.resolve();
    expect(closed).not.toHaveBeenCalled();
    expect(reveal).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
    expect(boot.isBootHandoffPending()).toBe(true);

    boot.bindBootSplash({ mainWindow: () => win as never, revealMainWindow: reveal });
    boot.markMainWindowReady();
    await Promise.resolve();
    expect(reveal).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledOnce();
    expect(boot.isBootHandoffPending()).toBe(false);
  });

  it('reveals via post-fuse grace if fuse fired before mainWindow existed and ready-to-show never fires', async () => {
    const win = fakeMainWindow();
    const reveal = vi.fn();
    const settled = vi.fn();
    const boot = await import('./bootSplash');
    void boot.whenBootHandoffSettled().then(settled);
    boot.createSplashWindow({ hidden: false });

    vi.advanceTimersByTime(30_000);
    boot.bindBootSplash({ mainWindow: () => win as never, revealMainWindow: reveal });
    expect(reveal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000);
    await Promise.resolve();
    expect(reveal).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledOnce();
  });

  it('still arms the boot fuse when openSplashWindow throws or closeSplashWindow runs early', async () => {
    const win = fakeMainWindow();
    const reveal = vi.fn();
    const settled = vi.fn();
    env.throwOnOpen = true;
    const boot = await import('./bootSplash');
    void boot.whenBootHandoffSettled().then(settled);
    boot.createSplashWindow({ hidden: false });
    boot.closeSplashWindow();
    boot.bindBootSplash({ mainWindow: () => win as never, revealMainWindow: reveal });

    vi.advanceTimersByTime(30_000);
    await Promise.resolve();
    expect(reveal).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledOnce();
    expect(boot.isBootHandoffPending()).toBe(false);
  });

  it('closes splash immediately if the user reveals the window directly during boot', async () => {
    const settled = vi.fn();
    const boot = await import('./bootSplash');
    void boot.whenBootHandoffSettled().then(settled);
    boot.createSplashWindow({ hidden: false });
    boot.markMainWindowShown();
    await Promise.resolve();
    expect(closed).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledOnce();
    expect(boot.isBootHandoffPending()).toBe(false);
  });
});
