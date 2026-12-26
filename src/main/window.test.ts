import { EventEmitter } from 'node:events';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { EVENTS, NOTICE_OVERLAY_ARG, SEND } from '@shared/ipc';
import { normalizeSettings } from '@shared/settings';
import { HOUR_CYCLE_ARG } from '@shared/timeFormat';
import { RENDERER_MOUNT_TIMEOUT_MS } from './rendererRecovery';

type WebRequestErrorListener = (details: { error: string; url: string; webContentsId?: number }) => void;

const electron = vi.hoisted(() => ({
  ready: false,
  isPackaged: true,
  windowStateFile: '',
  nextWebContentsId: 1,
  ipcHandlers: new Map<string, ((event: unknown, ...args: unknown[]) => void)[]>(),
  webRequestErrorListener: null as WebRequestErrorListener | null,
  webRequestFilter: null as { urls: string[] } | null,
  sharedSession: {
    webRequest: {
      onErrorOccurred: (filter: { urls: string[] }, listener: WebRequestErrorListener) => {
        electron.webRequestFilter = filter;
        electron.webRequestErrorListener = listener;
      },
    },
  },
}));
// Electron 45's own pre-ready behaviour (electron_api_app.cc): the system locale throws until ready.
vi.mock('electron', () => ({
  app: {
    get isPackaged() { return electron.isPackaged; },
    isReady: () => electron.ready,
    getSystemLocale: () => {
      if (!electron.ready) throw new Error('app.getSystemLocale() can only be called after app is ready');
      return 'en-US';
    },
    commandLine: { getSwitchValue: () => '' },
  },
  BrowserWindow: class extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      id: electron.nextWebContentsId++,
      session: electron.sharedSession,
      isCrashed: () => false,
      isLoading: () => false,
      send: vi.fn(),
      setWindowOpenHandler: vi.fn(),
    });
    loadFile = vi.fn().mockResolvedValue(undefined);
    loadURL = vi.fn().mockResolvedValue(undefined);
    destroy = vi.fn();
    show = vi.fn();
    maximize = vi.fn();
    focus = vi.fn();
    setMenuBarVisibility = vi.fn();
    isDestroyed = () => false;
    isMaximized = () => false;
    isMinimized = () => false;
    getNormalBounds = () => ({ x: 0, y: 0, width: 1200, height: 800 });
  },
  ipcMain: {
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
      const list = electron.ipcHandlers.get(channel) ?? [];
      list.push(listener);
      electron.ipcHandlers.set(channel, list);
    },
  },
  nativeTheme: {}, Notification: {}, screen: {}, shell: {}, safeStorage: {},
}));

// `defaults` reports no clock toggle, so macOS falls through to the region locale whatever this host sets.
vi.mock('node:child_process', () => ({ spawnSync: () => ({ status: 1, stdout: '' }) }));
vi.mock('./paths', () => ({ appPaths: { get windowStateFile() { return electron.windowStateFile; } }, appIconPath: () => '', shellIconPath: () => '' }));
vi.mock('./settingsStore', async () => ({
  getSettings: () => normalizeSettings({}),
  getSecrets: () => ({ remoteInstances: [{ id: 'other', label: 'Other', url: 'https://other.invalid', token: 't', linked: true }] }),
  setRemoteInstances: vi.fn(),
  onSettingsChange: vi.fn(),
  writeFileAtomic: (await import('node:fs')).writeFileSync,
}));

const realPlatform = process.platform;
Object.defineProperty(process, 'platform', { value: 'darwin' });
afterAll(() => Object.defineProperty(process, 'platform', { value: realPlatform }));

it('reads the OS clock only after app ready, so importing window modules never touches ready-only APIs', async () => {
  const { createElectronRuntime } = await import('./electronRuntime');
  const { setHostRuntime } = await import('./runtime');
  setHostRuntime(createElectronRuntime());
  try {
    const { rendererPreferences } = await import('./window');
    await import('./notifier');
    const { systemHourCycle } = await import('./hourCycle');
    expect(() => systemHourCycle()).toThrow(/before app ready/);
    electron.ready = true;
    expect(rendererPreferences().additionalArguments).toEqual([`${HOUR_CYCLE_ARG}h12`, NOTICE_OVERLAY_ARG]);
  } finally {
    setHostRuntime(null);
  }
});

const RELOAD_DELAYS_MS = [500, 1_000, 2_000] as const;
const FIRST_RELOAD_DELAY_MS = RELOAD_DELAYS_MS[0];

describe('main window renderer recovery', () => {
  let windowModule: typeof import('./window');
  let mainWindow: BrowserWindow;
  const rendererGone = (reason = 'oom') => {
    mainWindow.webContents.emit('render-process-gone', {}, { reason, exitCode: 1 });
  };
  const failed = (code: number, isMainFrame: boolean) => {
    mainWindow.webContents.emit('did-fail-load', {}, code, 'load failed', 'file:///index.html', isMainFrame);
  };
  const emitMounted = (win: BrowserWindow = mainWindow, parentFrame: unknown = null) => {
    for (const handler of electron.ipcHandlers.get(SEND.rendererMounted) ?? []) {
      handler({ sender: win.webContents, senderFrame: { parent: parentFrame } });
    }
  };
  const exhaustReloads = () => {
    for (const delay of RELOAD_DELAYS_MS) {
      rendererGone();
      vi.advanceTimersByTime(delay);
      emitMounted();
      mainWindow.webContents.emit('did-finish-load');
    }
    rendererGone();
  };

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    electron.ready = true;
    electron.isPackaged = true;
    electron.ipcHandlers.clear();
    electron.webRequestErrorListener = null;
    electron.webRequestFilter = null;
    delete process.env.ELECTRON_RENDERER_URL;
    windowModule = await import('./window');
    mainWindow = windowModule.createMainWindow(false);
  });

  afterEach(() => {
    delete process.env.ELECTRON_RENDERER_URL;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reloads a crashed hidden renderer after backoff', () => {
    rendererGone();
    expect(console.error).toHaveBeenCalledWith('[window] renderer process gone (reason=oom, exitCode=1)');
    vi.advanceTimersByTime(FIRST_RELOAD_DELAY_MS - 1);
    expect(mainWindow.loadFile).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(mainWindow.loadFile).toHaveBeenCalledTimes(2);
    expect(mainWindow.show).not.toHaveBeenCalled();
  });

  it('ignores clean exits and cancels recovery on quit', () => {
    rendererGone('clean-exit');
    vi.runAllTimers();
    expect(console.error).not.toHaveBeenCalled();
    expect(mainWindow.loadFile).toHaveBeenCalledOnce();

    rendererGone();
    windowModule.markQuitting();
    rendererGone();
    vi.runAllTimers();
    expect(console.error).toHaveBeenCalledOnce();
    expect(mainWindow.loadFile).toHaveBeenCalledOnce();
  });

  it('caps reloads across successful page loads and notifies once', () => {
    const onCap = vi.fn();
    windowModule.onRendererCrashCap(onCap);
    exhaustReloads();
    rendererGone();
    vi.runAllTimers();
    expect(mainWindow.loadFile).toHaveBeenCalledTimes(4);
    expect(onCap).toHaveBeenCalledExactlyOnceWith({ reason: 'oom', count: 4 });
  });

  it('reloads on show after a capped error page finishes loading and resets the crash streak', () => {
    const onCap = vi.fn();
    windowModule.onRendererCrashCap(onCap);
    exhaustReloads();
    failed(-6, true);
    mainWindow.webContents.emit('did-finish-load');

    windowModule.showMainWindow();
    expect(mainWindow.loadFile).toHaveBeenCalledTimes(5);
    expect(mainWindow.show).toHaveBeenCalledOnce();

    exhaustReloads();
    expect(mainWindow.loadFile).toHaveBeenCalledTimes(8);
    expect(onCap).toHaveBeenCalledTimes(2);
    expect(onCap).toHaveBeenLastCalledWith({ reason: 'oom', count: 4 });
  });

  it('keeps the pending reload and crash streak when shown during backoff', () => {
    vi.spyOn(mainWindow.webContents, 'isCrashed').mockReturnValue(true);
    rendererGone();

    windowModule.showMainWindow();
    expect(mainWindow.show).toHaveBeenCalledOnce();
    expect(mainWindow.loadFile).toHaveBeenCalledOnce();
    vi.runAllTimers();
    expect(mainWindow.loadFile).toHaveBeenCalledTimes(2);

    rendererGone();
    vi.advanceTimersByTime(RELOAD_DELAYS_MS[1] - 1);
    expect(mainWindow.loadFile).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(mainWindow.loadFile).toHaveBeenCalledTimes(3);
  });

  it('delivers a show-and-send event only after the recovered renderer mounts, never to a failed blank load', () => {
    rendererGone();
    windowModule.showWindowAndSend('channel', 'payload');
    expect(mainWindow.webContents.send).not.toHaveBeenCalledWith('channel', 'payload');
    vi.runAllTimers();
    // A blank did-finish-load before renderer:mounted must not consume the queued navigation event.
    mainWindow.webContents.emit('did-finish-load');
    expect(mainWindow.webContents.send).not.toHaveBeenCalledWith('channel', 'payload');
    emitMounted(mainWindow, null);
    expect(mainWindow.webContents.send).toHaveBeenCalledWith('channel', 'payload');

    // Once mounted, a follow-up navigation delivers immediately even while isLoading() is still true before load.
    vi.spyOn(mainWindow.webContents, 'isLoading').mockReturnValue(true);
    windowModule.showWindowAndSend('channel', 'second');
    expect(mainWindow.webContents.send).toHaveBeenCalledWith('channel', 'second');
  });

  it('opens a notice about this computer on its own page, after leaving the linked instance shown', async () => {
    const { setHostRuntime } = await import('./runtime');
    const { createNodeRuntime } = await import('./nodeRuntime');
    setHostRuntime({ ...createNodeRuntime(), fetch: () => new Promise(() => {}) });
    const { remoteSession } = await import('./remoteService');
    const { openNoticeTarget } = await import('./notifier');
    try {
      emitMounted();
      for (const [target, ...event] of [['proxy', EVENTS.onOpenProxy, undefined], ['updates', EVENTS.onOpenSettings, 'updates'], ['capture', EVENTS.onOpenSettings, 'capture']] as const) {
        remoteSession.select('other');
        emitMounted();
        vi.mocked(mainWindow.webContents.send).mockClear();
        vi.mocked(mainWindow.loadFile).mockClear();

        openNoticeTarget(target);
        expect(remoteSession.activeId()).toBeNull();
        expect(mainWindow.loadFile).toHaveBeenCalledOnce();
        expect(mainWindow.webContents.send).not.toHaveBeenCalledWith(...event);
        emitMounted();
        expect(mainWindow.webContents.send).toHaveBeenCalledWith(...event);
      }

      // Already on this computer: no reload.
      openNoticeTarget('proxy');
      expect(mainWindow.loadFile).toHaveBeenCalledOnce();
      // A notice that only shows the window leaves the instance alone.
      remoteSession.select('other');
      openNoticeTarget('window');
      expect(remoteSession.activeId()).toBe('other');
      openNoticeTarget('usage');
      expect(remoteSession.activeId()).toBeNull();
    } finally {
      remoteSession.dispose();
      setHostRuntime(null);
    }
  });

  it('only recovers from a main-frame navigation failure that was not aborted', () => {
    failed(-6, false);
    failed(-3, true);
    vi.runAllTimers();
    expect(console.error).not.toHaveBeenCalled();
    expect(mainWindow.loadFile).toHaveBeenCalledOnce();

    failed(-6, true);
    vi.advanceTimersByTime(FIRST_RELOAD_DELAY_MS);
    expect(console.error).toHaveBeenCalledOnce();
    expect(mainWindow.loadFile).toHaveBeenCalledTimes(2);
  });

  it('reloads when a page finishes loading without mounting its entry script, and ignores subframes', () => {
    mainWindow.webContents.emit('did-finish-load');
    // A subframe mount signal must not satisfy the top-level window contract.
    emitMounted(mainWindow, {});
    vi.advanceTimersByTime(RENDERER_MOUNT_TIMEOUT_MS - 1);
    expect(mainWindow.loadFile).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(FIRST_RELOAD_DELAY_MS);
    expect(mainWindow.loadFile).toHaveBeenCalledTimes(2);

    // Once the top-level frame mounts, no further reload is scheduled.
    emitMounted(mainWindow, null);
    mainWindow.webContents.emit('did-finish-load');
    vi.runAllTimers();
    expect(mainWindow.loadFile).toHaveBeenCalledTimes(2);
  });

  it('recovers immediately on dev-server subresource failures before mount and coalesces bursts', async () => {
    vi.resetModules();
    electron.isPackaged = false;
    electron.ipcHandlers.clear();
    electron.webRequestErrorListener = null;
    process.env.ELECTRON_RENDERER_URL = 'http://127.0.0.1:5175';
    windowModule = await import('./window');
    mainWindow = windowModule.createMainWindow(false);
    expect(electron.webRequestFilter).toEqual({ urls: ['http://127.0.0.1:5175/*'] });
    expect(mainWindow.loadURL).toHaveBeenCalledWith('http://127.0.0.1:5175/index.html');

    // Benign aborts never trigger recovery.
    electron.webRequestErrorListener!({
      error: 'net::ERR_ABORTED',
      url: 'http://127.0.0.1:5175/src/main.tsx',
      webContentsId: mainWindow.webContents.id,
    });
    vi.runAllTimers();
    expect(mainWindow.loadURL).toHaveBeenCalledTimes(1);

    // A burst of ERR_NETWORK_CHANGED across many static modules counts as one recovery attempt.
    for (let i = 0; i < 60; i++) {
      electron.webRequestErrorListener!({
        error: 'net::ERR_NETWORK_CHANGED',
        url: `http://127.0.0.1:5175/src/mod-${i}.ts`,
        webContentsId: mainWindow.webContents.id,
      });
    }
    mainWindow.webContents.emit('did-finish-load');
    vi.advanceTimersByTime(FIRST_RELOAD_DELAY_MS);
    expect(mainWindow.loadURL).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledOnce();

    // Errors after mount do not trigger full-page reloads.
    emitMounted(mainWindow, null);
    mainWindow.webContents.emit('did-finish-load');
    electron.webRequestErrorListener!({
      error: 'net::ERR_NETWORK_CHANGED',
      url: 'http://127.0.0.1:5175/src/late.ts',
      webContentsId: mainWindow.webContents.id,
    });
    vi.runAllTimers();
    expect(mainWindow.loadURL).toHaveBeenCalledTimes(2);
  });

  it('reloads an unmounted main window when shown, and also recovers notice.html windows', async () => {
    // Main window finished loading without mounting: showing recovers it immediately.
    mainWindow.webContents.emit('did-finish-load');
    windowModule.showMainWindow();
    expect(mainWindow.loadFile).toHaveBeenCalledTimes(2);

    // Notice overlay loaded via loadRendererPage shares the same mount-timeout contract and destroys itself on cap.
    const { BrowserWindow: MockBrowserWindow } = await import('electron');
    const noticeWin = new MockBrowserWindow();
    windowModule.loadRendererPage(noticeWin, 'notice.html');
    expect(noticeWin.loadFile).toHaveBeenCalledTimes(1);
    for (const delay of RELOAD_DELAYS_MS) {
      noticeWin.webContents.emit('did-finish-load');
      vi.advanceTimersByTime(RENDERER_MOUNT_TIMEOUT_MS + delay);
    }
    expect(noticeWin.loadFile).toHaveBeenCalledTimes(4);
    expect(noticeWin.destroy).not.toHaveBeenCalled();
    // Fourth unmounted load hits the cap and destroys the overlay so the next notice creates a fresh window.
    noticeWin.webContents.emit('did-finish-load');
    vi.advanceTimersByTime(RENDERER_MOUNT_TIMEOUT_MS);
    expect(noticeWin.destroy).toHaveBeenCalledOnce();
  });

  it('defers saved maximize until the window is revealed so hidden boot never flashes', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const dir = mkdtempSync(path.join(tmpdir(), 'spillway-win-state-'));
    try {
      electron.windowStateFile = path.join(dir, 'window-state.json');
      writeFileSync(electron.windowStateFile, JSON.stringify({ width: 1200, height: 800, maximized: true }), 'utf8');
      const hidden = windowModule.createMainWindow(false);
      expect(hidden.maximize).not.toHaveBeenCalled();
      windowModule.showMainWindow();
      expect(hidden.maximize).toHaveBeenCalledOnce();
      expect(hidden.show).toHaveBeenCalledOnce();
      windowModule.showMainWindow();
      expect(hidden.maximize).toHaveBeenCalledOnce();
    } finally {
      electron.windowStateFile = '';
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the saved maximized state when a hidden window quits without being shown', async () => {
    const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const dir = mkdtempSync(path.join(tmpdir(), 'spillway-win-state-'));
    const savedMaximized = () => (JSON.parse(readFileSync(electron.windowStateFile, 'utf8')) as { maximized: boolean }).maximized;
    try {
      electron.windowStateFile = path.join(dir, 'window-state.json');
      writeFileSync(electron.windowStateFile, JSON.stringify({ width: 1200, height: 800, maximized: true }), 'utf8');
      const hidden = windowModule.createMainWindow(false);
      windowModule.markQuitting();
      hidden.emit('close', { preventDefault: vi.fn() });
      expect(savedMaximized()).toBe(true);
      // Shown and un-maximized since: the live state wins again.
      windowModule.showMainWindow();
      hidden.emit('close', { preventDefault: vi.fn() });
      expect(savedMaximized()).toBe(false);
    } finally {
      electron.windowStateFile = '';
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
