// Coordinates the boot splash lifecycle, dev-launcher handoff, step timeline, and main-window reveal.
import { app, ipcMain, type BrowserWindow, type IpcMainEvent } from 'electron';
import { APP_NAME } from '@shared/app';
import { SEND } from '@shared/ipcChannels';
import { DEV_LAUNCH_ENV, devLaunchTimeline, parseDevLaunch } from './devLaunch.ts';
import { shellIconPath, splashDirPath } from './paths';
import { stepsFor, type SplashStepId, type SplashTimeline } from './splashSteps.ts';
import { writeSplashTimeline } from './splashTimeline.ts';
import { openSplashWindow, type SplashWindow } from './splashWindow.ts';

// Upper bound so a stalled startup never leaves the user trapped behind the splash.
const SPLASH_MAX_LIFETIME_MS = 30_000;
// If the window painted but the renderer never signalled app:ready, reveal anyway.
const APP_READY_GRACE_MS = 10_000;
// Dev handoff is loopback HTTP; short timeout keeps shutdown/fallback snappy.
const DEV_HANDOFF_TIMEOUT_MS = 2_000;
const DEV_WINDOW_QUERY_TIMEOUT_MS = 300;
const MEDIA_SOURCE_ID_RE = /^window:\d+:\d+$/;

const devLaunch = parseDevLaunch(process.env[DEV_LAUNCH_ENV]);
const splashMode = devLaunch ? 'dev' : 'app';
const launchStartAt = devLaunch ? devLaunch.start : Math.round(performance.timeOrigin);
const stepsDone: SplashTimeline = devLaunch ? devLaunchTimeline(devLaunch) : {};

let splash: SplashWindow | null = null;
let devSplashReleased = false;
let devSplashWindowId = devLaunch?.splashWindowId;
let splashFuse: ReturnType<typeof setTimeout> | null = null;
let appReadyGrace: ReturnType<typeof setTimeout> | null = null;

let launchedHidden = false;
let showRequestedDuringBoot = false;
let handoffPending = true;
let mainWindowPainted = false;
let revealWhenPainted = false;

let getMainWindow: (() => BrowserWindow | null) | null = null;
let revealMain: (() => void) | null = null;
let onHandoffDone: (() => void) | null = null;
let ipcRegistered = false;

function releaseDevSplash(): void {
  if (devSplashReleased) return;
  devSplashReleased = true;
  const handoff = devLaunch?.handoff;
  if (!handoff) return;
  void fetch(`${handoff.url}/splash-shown`, {
    method: 'POST',
    headers: { authorization: `Bearer ${handoff.token}` },
    signal: AbortSignal.timeout(DEV_HANDOFF_TIMEOUT_MS),
  }).catch(() => undefined);
}

function queryLateDevSplashWindow(): void {
  if (devSplashWindowId || !devLaunch?.handoff) return;
  const { url, token } = devLaunch.handoff;
  void fetch(`${url}/window`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(DEV_WINDOW_QUERY_TIMEOUT_MS),
  })
    .then((res) => (res.ok ? (res.json() as Promise<{ id?: unknown }>) : null))
    .then((body) => {
      if (typeof body?.id === 'string' && MEDIA_SOURCE_ID_RE.test(body.id)) devSplashWindowId = body.id;
    })
    .catch(() => undefined);
}

function clearTimers(): void {
  if (splashFuse !== null) {
    clearTimeout(splashFuse);
    splashFuse = null;
  }
  if (appReadyGrace !== null) {
    clearTimeout(appReadyGrace);
    appReadyGrace = null;
  }
}

export function isBootHandoffPending(): boolean {
  return handoffPending;
}

export function requestShowAfterBoot(): void {
  showRequestedDuringBoot = true;
}

/** Stays hidden in the tray through boot unless a second launch or activation asked for the window. */
export function keepHiddenAtBoot(): boolean {
  return launchedHidden && !showRequestedDuringBoot;
}

export function finishSplashStep(id: SplashStepId): void {
  if (stepsDone[id] !== undefined) return;
  stepsDone[id] = Math.max(0, Math.round(performance.timeOrigin + performance.now()) - launchStartAt);
  splash?.progress({ ...stepsDone });
  if (stepsFor(splashMode).every((step) => stepsDone[step.id] !== undefined)) {
    writeSplashTimeline(app.getPath('userData'), splashMode, stepsDone);
  }
}

export function closeSplashWindow(): void {
  releaseDevSplash();
  clearTimers();
  try {
    splash?.close();
  } catch (err) {
    console.error('[splash] failed to close splash window:', err);
  }
  splash = null;
}

function finishHandoffCallback(): void {
  const cb = onHandoffDone;
  onHandoffDone = null;
  cb?.();
}

function revealMainWindow(): void {
  revealWhenPainted = false;
  revealMain?.();
  closeSplashWindow();
  finishHandoffCallback();
}

function completeBootHandoff(reason: string, rendererConfirmed = false): void {
  if (!handoffPending) return;
  handoffPending = false;
  clearTimers();
  console.log(`[splash] boot handoff (${reason})`);

  if (keepHiddenAtBoot()) {
    closeSplashWindow();
    finishHandoffCallback();
    return;
  }
  if (!rendererConfirmed && !mainWindowPainted) {
    revealWhenPainted = true;
    return;
  }
  revealMainWindow();
}

/** Opens the boot splash immediately on app ready unless starting hidden in the tray. */
export function createSplashWindow(options: { hidden: boolean; onHandoffComplete?: () => void }): void {
  launchedHidden = options.hidden;
  onHandoffDone = options.onHandoffComplete ?? null;
  if (keepHiddenAtBoot()) {
    releaseDevSplash();
    return;
  }
  queryLateDevSplashWindow();
  try {
    splash = openSplashWindow({
      splashDir: splashDirPath(),
      profileDir: app.getPath('userData'),
      mode: splashMode,
      startAt: launchStartAt,
      icon: shellIconPath(),
      appName: APP_NAME,
      replaces: () => devSplashWindowId,
      onShown: releaseDevSplash,
    });
    splash.progress({ ...stepsDone });
    splash.window.on('closed', () => {
      splash = null;
    });
    splashFuse = setTimeout(() => {
      splashFuse = null;
      if (handoffPending) {
        console.warn(`[splash] fuse fired after ${SPLASH_MAX_LIFETIME_MS}ms; revealing main window`);
        completeBootHandoff('absolute splash fuse');
      }
      if (splash && !splash.window.isDestroyed()) revealMainWindow();
    }, SPLASH_MAX_LIFETIME_MS);
    splashFuse.unref?.();
  } catch (err) {
    console.error('[splash] failed to open splash window (continuing):', err);
    releaseDevSplash();
    splash = null;
  }
}

/** Binds main-window accessors and listens for `app:ready` from the main window's top frame only. */
export function bindBootSplash(deps: { mainWindow: () => BrowserWindow | null; revealMainWindow: () => void }): void {
  getMainWindow = deps.mainWindow;
  revealMain = deps.revealMainWindow;
  if (ipcRegistered) return;
  ipcRegistered = true;
  ipcMain.on(SEND.appReady, (event: IpcMainEvent) => {
    const main = getMainWindow?.();
    if (!main || main.isDestroyed() || event.sender !== main.webContents || event.senderFrame?.parent !== null) {
      console.warn(`[splash] ignored ${SEND.appReady} from non-main renderer`);
      return;
    }
    finishSplashStep('window');
    finishSplashStep('ready');
    completeBootHandoff('renderer reported app ready', true);
  });
}

/** Called on the main window's `ready-to-show` event. */
export function markMainWindowReady(): void {
  mainWindowPainted = true;
  finishSplashStep('window');
  if (revealWhenPainted) {
    revealMainWindow();
    return;
  }
  if (!handoffPending || appReadyGrace !== null) return;
  appReadyGrace = setTimeout(() => {
    appReadyGrace = null;
    completeBootHandoff(`renderer did not report ready within ${APP_READY_GRACE_MS}ms`);
  }, APP_READY_GRACE_MS);
  appReadyGrace.unref?.();
}

/** Ensures a direct reveal (e.g. tray click during boot) never leaves the splash open. */
export function markMainWindowShown(): void {
  if (handoffPending) {
    handoffPending = false;
    revealWhenPainted = false;
  }
  closeSplashWindow();
  finishHandoffCallback();
}
