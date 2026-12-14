// Shared renderer lifecycle recovery for both main and overlay windows: crash, nav error, dev subresource error, and failed module mount.
import { app, ipcMain, type BrowserWindow, type IpcMainEvent, type Session } from 'electron';
import { SEND } from '@shared/ipcChannels';
import { CrashWindow } from './crashWindow';

// Bound repeated reloads after a persistent renderer failure.
const RENDERER_MAX_RELOADS = 3;
// Count failures across successful page loads within a crash streak.
const RENDERER_CRASH_WINDOW_MS = 2 * 60_000;
// Pause briefly before trying to start the renderer again.
const RENDERER_RELOAD_BACKOFF_BASE_MS = 500;
// Static <script type="module"> executes before `load`, so `renderer:mounted` is already queued at did-finish-load.
export const RENDERER_MOUNT_TIMEOUT_MS = 2_000;
// Chromium net::ERR_ABORTED includes benign cancellation when a new navigation starts.
const ERR_ABORTED_CODE = -3;
const NET_ERR_ABORTED = 'net::ERR_ABORTED';

export interface RendererCrashInfo {
  readonly reason: string;
  readonly count: number;
}

export interface RendererRecovery {
  isMounted(): boolean;
  isUnmountedAfterLoad(): boolean;
  isCapped(): boolean;
  hasPendingReload(): boolean;
  whenMounted(callback: () => void): void;
  markLoading(): void;
  reloadNow(): void;
  clear(): void;
}

export interface AttachRendererRecoveryOptions {
  page: 'index.html' | 'notice.html';
  reload: () => void;
  isQuitting: () => boolean;
  onCap?: (info: RendererCrashInfo) => void;
}

interface TrackedEntry {
  readonly onMounted: () => void;
  readonly onSubresourceError: (error: string, url: string) => void;
}

const tracked = new Map<number, TrackedEntry>();
const hookedSessions = new WeakMap<Session, string>();
let mountIpcRegistered = false;

function ensureMountIpc(): void {
  if (mountIpcRegistered) return;
  mountIpcRegistered = true;
  ipcMain.on(SEND.rendererMounted, (event: IpcMainEvent) => {
    // Only top-level frames signal mount for their BrowserWindow.
    if (event.senderFrame && event.senderFrame.parent !== null) return;
    tracked.get(event.sender.id)?.onMounted();
  });
}

function devServerOrigin(): string | null {
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (app.isPackaged || !devUrl) return null;
  try {
    return new URL(devUrl).origin;
  } catch {
    return null;
  }
}

function ensureDevSubresourceHook(session: Session): void {
  const origin = devServerOrigin();
  if (!origin || hookedSessions.get(session) === origin) return;
  hookedSessions.set(session, origin);
  session.webRequest.onErrorOccurred({ urls: [`${origin}/*`] }, (details) => {
    if (details.error === NET_ERR_ABORTED || typeof details.webContentsId !== 'number') return;
    tracked.get(details.webContentsId)?.onSubresourceError(details.error, details.url);
  });
}

/** Attaches crash, main-frame error, dev subresource error, and mount-timeout recovery to a renderer window. */
export function attachRendererRecovery(win: BrowserWindow, options: AttachRendererRecoveryOptions): RendererRecovery {
  ensureMountIpc();
  const { webContents } = win;
  const webContentsId = webContents.id;
  if (webContents.session) ensureDevSubresourceHook(webContents.session);

  const crashWindow = new CrashWindow({
    maxAttempts: RENDERER_MAX_RELOADS,
    windowMs: RENDERER_CRASH_WINDOW_MS,
    backoffBaseMs: RENDERER_RELOAD_BACKOFF_BASE_MS,
  });

  let mounted = false;
  let finishedLoad = false;
  let capped = false;
  let reloadTimer: NodeJS.Timeout | null = null;
  let mountTimer: NodeJS.Timeout | null = null;
  const mountWaiters: (() => void)[] = [];

  const clearReloadTimer = () => {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = null;
  };
  const clearMountTimer = () => {
    if (mountTimer) clearTimeout(mountTimer);
    mountTimer = null;
  };
  const clearAll = () => {
    clearReloadTimer();
    clearMountTimer();
    mountWaiters.length = 0;
  };

  const schedule = (reason: string) => {
    if (options.isQuitting() || reloadTimer || capped) return;
    clearMountTimer();
    const decision = crashWindow.record();
    if (decision.action === 'give-up') {
      capped = true;
      console.error(`[window] ${options.page} reload cap reached (reason=${reason}, count=${decision.count})`);
      options.onCap?.({ reason, count: decision.count });
      return;
    }
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      if (!win.isDestroyed() && !options.isQuitting()) options.reload();
    }, decision.delayMs);
  };

  const markLoading = () => {
    mounted = false;
    finishedLoad = false;
    clearMountTimer();
  };

  tracked.set(webContentsId, {
    onMounted: () => {
      mounted = true;
      clearMountTimer();
      const pending = mountWaiters.splice(0);
      for (const callback of pending) {
        if (!win.isDestroyed() && !options.isQuitting()) callback();
      }
    },
    onSubresourceError: (error, url) => {
      if (mounted || options.isQuitting() || reloadTimer || capped) return;
      console.error(`[window] ${options.page} subresource failed before mount (error=${error}, url=${url})`);
      schedule(error);
    },
  });

  webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) markLoading();
  });

  webContents.on('did-finish-load', () => {
    finishedLoad = true;
    if (mounted || options.isQuitting() || reloadTimer || capped) return;
    clearMountTimer();
    mountTimer = setTimeout(() => {
      mountTimer = null;
      if (mounted || win.isDestroyed() || options.isQuitting()) return;
      console.error(`[window] ${options.page} finished loading without mounting within ${RENDERER_MOUNT_TIMEOUT_MS}ms`);
      schedule('mount-timeout');
    }, RENDERER_MOUNT_TIMEOUT_MS);
    mountTimer.unref?.();
  });

  webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
    if (options.isQuitting() || reason === 'clean-exit') return;
    mounted = false;
    console.error(`[window] renderer process gone (reason=${reason}, exitCode=${exitCode})`);
    schedule(reason);
  });

  webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (options.isQuitting() || !isMainFrame || code === ERR_ABORTED_CODE) return;
    console.error(`[window] page failed to load (code=${code}, description=${description}, url=${url})`);
    schedule(description);
  });

  win.on('closed', () => {
    clearAll();
    tracked.delete(webContentsId);
  });

  return {
    isMounted: () => mounted,
    isUnmountedAfterLoad: () => finishedLoad && !mounted,
    isCapped: () => capped,
    hasPendingReload: () => reloadTimer !== null,
    whenMounted: (callback) => {
      // Once renderer:mounted arrives, listeners are registered even if subresources keep isLoading() true until load.
      if (mounted && !reloadTimer) callback();
      else mountWaiters.push(callback);
    },
    markLoading,
    reloadNow: () => {
      if (capped) {
        capped = false;
        crashWindow.reset();
      }
      clearReloadTimer();
      clearMountTimer();
      options.reload();
    },
    clear: clearAll,
  };
}
