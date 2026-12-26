import { HOUR_CYCLE_ARG } from '@shared/timeFormat';
import { systemHourCycle } from './hourCycle';
import { supportsNoticeOverlay } from '@cujuju/electron-notices';
import { app, BrowserWindow, nativeTheme, screen, shell } from 'electron';
import { APP_NAME } from '@shared/app';
import { EVENTS, NOTICE_OVERLAY_ARG } from '@shared/ipc';
import { resolveTheme } from '@shared/themes';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { appPaths, shellIconPath } from './paths';
import { getSettings, writeFileAtomic } from './settingsStore';
import { attachRendererRecovery, type RendererCrashInfo, type RendererRecovery } from './rendererRecovery';

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 860;
const MIN_WIDTH = 900;
const MIN_HEIGHT = 600;
const STATE_SAVE_DEBOUNCE_MS = 500;
const isMac = process.platform === 'darwin';
/** Centres the macOS traffic lights (about 14px tall) in the 36px --titlebar-height. */
const TRAFFIC_LIGHTS = { x: 14, y: 11 };

/** Windows and Linux draw title bar controls in the renderer; macOS keeps native traffic lights. */
const chrome: Electron.BrowserWindowConstructorOptions = isMac
  ? { titleBarStyle: 'hiddenInset', trafficLightPosition: TRAFFIC_LIGHTS }
  : { frame: false };

interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

export type { RendererCrashInfo };

let win: BrowserWindow | null = null;
let mainRecovery: RendererRecovery | null = null;
let pendingMaximize = false;
let quitting = false;
let saveTimer: NodeJS.Timeout | null = null;
let crashCapListener: ((info: RendererCrashInfo) => void) | undefined;
const recoveries = new WeakMap<BrowserWindow, RendererRecovery>();
const activeRecoveries = new Set<RendererRecovery>();

export function onRendererCrashCap(listener: (info: RendererCrashInfo) => void): void {
  crashCapListener = listener;
}

export const markQuitting = () => {
  quitting = true;
  for (const recovery of activeRecoveries) recovery.clear();
};
export const isQuitting = () => quitting;
export const mainWindow = () => (win && !win.isDestroyed() ? win : null);

function loadState(): WindowState | null {
  try {
    if (!existsSync(appPaths.windowStateFile)) return null;
    const s = JSON.parse(readFileSync(appPaths.windowStateFile, 'utf8')) as WindowState;
    if (typeof s.width !== 'number' || typeof s.height !== 'number') return null;
    // Drop a position that no longer lands on any display (monitor unplugged).
    const onScreen = s.x !== undefined && s.y !== undefined &&
      screen.getAllDisplays().some(({ workArea: a }) => s.x! >= a.x && s.y! >= a.y && s.x! < a.x + a.width && s.y! < a.y + a.height);
    return onScreen ? s : { width: s.width, height: s.height, maximized: s.maximized };
  } catch {
    return null;
  }
}

function saveState(): void {
  const w = mainWindow();
  if (!w) return;
  const b = w.getNormalBounds();
  writeFileAtomic(appPaths.windowStateFile, JSON.stringify({ ...b, maximized: pendingMaximize || w.isMaximized() }));
}

function scheduleSave(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(saveState, STATE_SAVE_DEBOUNCE_MS);
}

/** The theme's page colour, so the first frame and resize edges match the UI. */
const themeBackground = () => resolveTheme(getSettings().general.theme, nativeTheme.shouldUseDarkColors).palette.background;

export function syncWindowBackground(): void {
  mainWindow()?.setBackgroundColor(themeBackground());
}

function applyPendingMaximize(w: BrowserWindow): void {
  if (!pendingMaximize) return;
  pendingMaximize = false;
  w.maximize();
}

export function showMainWindow(): void {
  const existing = mainWindow();
  const w = existing ?? createMainWindow(true);
  if (
    existing
    && mainRecovery
    && !mainRecovery.hasPendingReload()
    && (mainRecovery.isCapped() || w.webContents.isCrashed() || mainRecovery.isUnmountedAfterLoad())
  ) {
    mainRecovery.reloadNow();
  }
  if (w.isMinimized()) w.restore();
  applyPendingMaximize(w);
  w.show();
  w.focus();
}

export const noticeOverlayEnvironment = {
  platform: process.platform,
  sessionType: process.env.XDG_SESSION_TYPE,
  ozonePlatform: app.commandLine.getSwitchValue('ozone-platform'),
};
export const noticeOverlaySupported = supportsNoticeOverlay(noticeOverlayEnvironment);

/** Every renderer page runs sandboxed behind the same preload (window.api). Built per window: the OS clock read needs app ready. */
export function rendererPreferences(): Electron.WebPreferences {
  return {
    preload: path.join(import.meta.dirname, '../preload/index.cjs'),
    // Renderers format times with the OS clock setting, read once at launch.
    additionalArguments: [HOUR_CYCLE_ARG + (systemHourCycle() ?? ''), ...(noticeOverlaySupported ? [NOTICE_OVERLAY_ARG] : [])],
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  };
}

function ensureRecovery(w: BrowserWindow, page: 'index.html' | 'notice.html', onCap?: (info: RendererCrashInfo) => void): RendererRecovery {
  const existing = recoveries.get(w);
  if (existing) return existing;
  // A capped notice overlay must be destroyed so createNoticeOverlay() resets and creates a fresh window on the next notice.
  const handleCap = onCap ?? (page === 'notice.html'
    ? () => { if (!w.isDestroyed()) w.destroy(); }
    : undefined);
  const recovery = attachRendererRecovery(w, {
    page,
    reload: () => loadRendererPage(w, page),
    isQuitting: () => quitting,
    onCap: handleCap,
  });
  recoveries.set(w, recovery);
  activeRecoveries.add(recovery);
  w.on('closed', () => activeRecoveries.delete(recovery));
  return recovery;
}

/** Loads a renderer page from the dev server in development, else from the build. */
export function loadRendererPage(w: BrowserWindow, page: 'index.html' | 'notice.html'): void {
  ensureRecovery(w, page).markLoading();
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  const load = !app.isPackaged && devUrl
    ? w.loadURL(new URL(page, `${devUrl}/`).href)
    : w.loadFile(path.join(import.meta.dirname, '../renderer', page));
  // did-fail-load reports navigation failures.
  void load.catch(() => {});
}

/** Loads the main page afresh; its state and subscriptions start over. */
export function reloadMainWindow(): void {
  const w = mainWindow();
  if (w) loadRendererPage(w, 'index.html');
}

/** Shows the window and sends it one event once its renderer entry script has mounted. */
export function showWindowAndSend(channel: string, payload?: unknown): void {
  showMainWindow();
  if (!mainWindow() || !mainRecovery) return;
  mainRecovery.whenMounted(() => mainWindow()?.webContents.send(channel, payload));
}

export interface CreateMainWindowOptions {
  onReadyToShow?: () => void;
  onFirstShow?: () => void;
}

export function createMainWindow(show: boolean, options?: CreateMainWindowOptions): BrowserWindow {
  const saved = loadState();
  // Defer maximize until reveal so Windows/Linux never flash an unready window over the splash.
  pendingMaximize = Boolean(saved?.maximized);
  win = new BrowserWindow({
    width: saved?.width ?? DEFAULT_WIDTH,
    height: saved?.height ?? DEFAULT_HEIGHT,
    ...(saved?.x !== undefined ? { x: saved.x, y: saved.y } : {}),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    ...chrome,
    show: false,
    backgroundColor: themeBackground(),
    icon: shellIconPath(),
    title: APP_NAME,
    webPreferences: rendererPreferences(),
  });
  win.setMenuBarVisibility(false);
  win.on('resize', scheduleSave);
  win.on('move', scheduleSave);
  win.on('maximize', () => win?.webContents.send(EVENTS.onMaximized, true));
  win.on('unmaximize', () => win?.webContents.send(EVENTS.onMaximized, false));
  // Events fire only on change; a fresh page (launch maximized, reload) needs the current state.
  win.webContents.on('did-finish-load', () => {
    if (win) win.webContents.send(EVENTS.onMaximized, win.isMaximized());
  });
  mainRecovery = ensureRecovery(win, 'index.html', (info) => crashCapListener?.(info));
  win.webContents.on('unresponsive', () => console.warn('[window] renderer unresponsive'));
  win.webContents.on('responsive', () => console.warn('[window] renderer responsive'));
  win.on('close', (e) => {
    saveState();
    if (!quitting && getSettings().general.closeToTray) {
      e.preventDefault();
      win?.hide();
    }
  });
  // 'minimize' is not cancellable; hide the minimized window so it leaves the taskbar.
  win.on('minimize', () => {
    if (getSettings().general.minimizeToTray) win?.hide();
  });
  // macOS: a tray-only app leaves the Dock and Cmd-Tab while its window is hidden.
  if (isMac) {
    win.on('hide', () => app.dock?.hide());
    win.on('show', () => void app.dock?.show());
  }
  win.on('closed', () => {
    mainRecovery?.clear();
    mainRecovery = null;
    pendingMaximize = false;
    win = null;
    if (!quitting && !getSettings().general.closeToTray) app.quit();
  });
  // Links open in the default browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.once('show', () => options?.onFirstShow?.());
  win.once('ready-to-show', () => {
    if (show && win) {
      applyPendingMaximize(win);
      win.show();
    }
    options?.onReadyToShow?.();
  });
  loadRendererPage(win, 'index.html');
  return win;
}
