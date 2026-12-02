// Coordinates the boot splash lifecycle, dev-launcher handoff, step timeline, and main-window reveal.
import { app, ipcMain, type BrowserWindow, type IpcMainEvent } from 'electron';
import { APP_NAME } from '@shared/app';
import { SEND } from '@shared/ipcChannels';
import { DEV_LAUNCH_ENV, devLaunchTimeline, parseDevLaunch } from './devLaunch.ts';
import { shellIconPath, splashDirPath } from './paths';
import { stepsFor, type SplashStepId, type SplashTimeline } from './splashSteps.ts';
import { writeSplashTimeline } from './splashTimeline.ts';
import { openSplashWindow, type SplashWindow } from './splashWindow.ts';

// Upper bound so a stalled startup never leaves the user trapped behind the splash or a pending handoff.
const SPLASH_MAX_LIFETIME_MS = 30_000;
// If the window painted (or fuse already fired) and app:ready never arrives, reveal anyway.
const APP_READY_GRACE_MS = 10_000;
// Dev handoff is loopback HTTP; short timeout keeps shutdown/fallback snappy.
const DEV_HANDOFF_TIMEOUT_MS = 2_000;
const DEV_WINDOW_QUERY_TIMEOUT_MS = 300;
const MEDIA_SOURCE_ID_RE = /^window:\d+:\d+$/;

/**
 * `pending`: normal boot in progress.
 * `waiting-window`: fuse fired before mainWindow existed; reveal as soon as it paints.
 * `settled`: mainWindow revealed, or hidden boot completed.
 */
type HandoffPhase = 'pending' | 'waiting-window' | 'settled';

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
let handoffPhase: HandoffPhase = 'pending';
let mainWindowPainted = false;

let getMainWindow: (() => BrowserWindow | null) | null = null;
let revealMain: (() => void) | null = null;
let ipcRegistered = false;

let resolveSettled: (() => void) | null = null;
const settledPromise = new Promise<void>((resolve) => {
  resolveSettled = resolve;
});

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

function settleHandoff(): void {
  if (handoffPhase === 'settled') return;
  handoffPhase = 'settled';
  clearTimers();
  const resolve = resolveSettled;
  resolveSettled = null;
  resolve?.();
}

export function isBootHandoffPending(): boolean {
  return handoffPhase !== 'settled';
}

/** Resolves once boot handoff genuinely finishes (window revealed or hidden boot settled). */
export function whenBootHandoffSettled(): Promise<void> {
  return settledPromise;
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

/** Closes the splash window only; boot handoff timers stay armed until handoff settles. */
export function closeSplashWindow(): void {
  releaseDevSplash();
  try {
    splash?.close();
  } catch (err) {
    console.error('[splash] failed to close splash window:', err);
  }
  splash = null;
}

function revealMainWindow(): void {
  settleHandoff();
  revealMain?.();
  closeSplashWindow();
}

function armAppReadyGrace(reason: string): void {
  if (handoffPhase === 'settled' || appReadyGrace !== null) return;
  appReadyGrace = setTimeout(() => {
    appReadyGrace = null;
    completeBootHandoff(reason, true);
  }, APP_READY_GRACE_MS);
  appReadyGrace.unref?.();
}

function armBootFuse(): void {
  if (handoffPhase === 'settled' || splashFuse !== null) return;
  splashFuse = setTimeout(() => {
    splashFuse = null;
    if (handoffPhase === 'settled') return;
    console.warn(`[splash] fuse fired after ${SPLASH_MAX_LIFETIME_MS}ms; forcing boot handoff`);
    completeBootHandoff('absolute splash fuse', true);
  }, SPLASH_MAX_LIFETIME_MS);
  splashFuse.unref?.();
}

function completeBootHandoff(reason: string, forceReveal = false): void {
  if (handoffPhase === 'settled') return;
  console.log(`[splash] boot handoff (${reason})`);

  if (keepHiddenAtBoot()) {
    closeSplashWindow();
    settleHandoff();
    return;
  }
  const hasMain = Boolean(getMainWindow?.() && !getMainWindow()!.isDestroyed());
  if (!hasMain || (!forceReveal && !mainWindowPainted)) {
    // Keep any non-topmost splash visible until mainWindow exists; closing early leaves nothing on screen.
    handoffPhase = 'waiting-window';
    if (hasMain) armAppReadyGrace(`window did not paint within ${APP_READY_GRACE_MS}ms after fuse`);
    return;
  }
  revealMainWindow();
}

/** Opens the boot splash immediately on app ready (unless hidden) and always arms the boot fuse. */
export function createSplashWindow(options: { hidden: boolean }): void {
  launchedHidden = options.hidden;
  armBootFuse();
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
  // Fuse already fired before mainWindow existed: guard against a renderer hang before ready-to-show.
  if (handoffPhase === 'waiting-window') {
    armAppReadyGrace(`window did not paint within ${APP_READY_GRACE_MS}ms after fuse`);
  }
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
  if (handoffPhase === 'settled') return;
  if (handoffPhase === 'waiting-window') {
    completeBootHandoff('window painted after splash fuse', true);
    return;
  }
  armAppReadyGrace(`renderer did not report ready within ${APP_READY_GRACE_MS}ms`);
}

/** Ensures a direct reveal (e.g. tray click during boot) never leaves the splash open. */
export function markMainWindowShown(): void {
  settleHandoff();
  closeSplashWindow();
}
