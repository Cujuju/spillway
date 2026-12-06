// Opens resources/splash/splash.html and feeds it progress. Loaded both built and unbuilt (scripts/devSplash.mts).
import { BrowserWindow, nativeTheme } from 'electron';
import path from 'node:path';
import { stepsFor, type SplashMode, type SplashTimeline } from './splashSteps.ts';
import { loadSplashTheme } from './splashTheme.ts';
import { readSplashTimeline } from './splashTimeline.ts';

// Matches resources/splash/splash.html (.splash-window).
const SPLASH_WIDTH = 360;
const SPLASH_HEIGHT = 240;

// Resolves after two frames so the splash never flashes an empty bar on first show.
const PAINTED = 'new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(() => painted())))';

export interface SplashWindowOptions {
  /** Directory holding splash.html, splash.js, splash-progress.js and splash-preload.cjs. */
  splashDir: string;
  /** The app's profile directory: read for settings.json theme and the last timeline. */
  profileDir: string;
  mode: SplashMode;
  /** Launch start, epoch ms; step times count from it. */
  startAt: number;
  /** Window and taskbar icon path. */
  icon: string;
  /** Product name shown on the splash (Spillway or Spillway Dev). */
  appName: string;
  /** Media source id of a launcher splash to replace in z-order, read at show time. */
  replaces?: () => string | undefined;
  /** Fires once the splash has painted and been shown. */
  onShown?: () => void;
}

export interface SplashWindow {
  readonly window: BrowserWindow;
  /** Every finished step so far, ms from launch start. */
  progress(done: SplashTimeline): void;
  close(): void;
}

export function openSplashWindow(options: SplashWindowOptions): SplashWindow {
  const theme = loadSplashTheme(options.profileDir, nativeTheme.shouldUseDarkColors);
  // URI-encoded: JSON quotes do not survive Windows command-line quoting.
  const args = [
    `--splash-theme=${encodeURIComponent(JSON.stringify(theme))}`,
    `--splash-name=${encodeURIComponent(options.appName)}`,
  ];
  const window = new BrowserWindow({
    width: SPLASH_WIDTH,
    height: SPLASH_HEIGHT,
    frame: false,
    thickFrame: false,
    hasShadow: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    // On the taskbar: shows the launch has started and lets the user minimize it.
    minimizable: true,
    maximizable: false,
    fullscreenable: false,
    icon: options.icon,
    title: options.appName,
    center: true,
    show: false,
    webPreferences: {
      preload: path.join(options.splashDir, 'splash-preload.cjs'),
      additionalArguments: args,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  let loaded = false;
  // isDestroyed() stays false while the WebContents is being torn down; showing then crashes Electron (#511).
  let closing = false;
  window.once('close', () => { closing = true; });
  let latest: SplashTimeline = {};
  const send = (): void => {
    if (loaded && !window.isDestroyed()) window.webContents.send('splash:progress', { done: { ...latest } });
  };

  void window.loadFile(path.join(options.splashDir, 'splash.html'));
  window.webContents.once('did-finish-load', () => {
    if (window.isDestroyed()) return;
    const last = readSplashTimeline(options.profileDir, options.mode);
    window.webContents.send('splash:init', {
      startAt: options.startAt,
      appName: options.appName,
      steps: stepsFor(options.mode).map((step) => ({ id: step.id, label: step.label, lastEndMs: last?.[step.id] ?? null })),
    });
    loaded = true;
    send();
    // A rejected paint means the page is gone (often mid-teardown): never show it.
    window.webContents.executeJavaScript(PAINTED).then(
      () => {
        if (closing || window.isDestroyed()) return;
        const replaces = options.replaces?.();
        if (replaces) {
          try {
            window.moveAbove(replaces);
          } catch (err) {
            console.warn('[splash] could not take the replaced splash window place in stack:', err);
          }
        }
        // Not always-on-top and never focused: any window the user clicks covers it.
        window.showInactive();
        options.onShown?.();
      },
      () => undefined,
    );
  });

  return {
    window,
    progress(done) {
      latest = done;
      send();
    },
    close() {
      loaded = false;
      closing = true;
      if (!window.isDestroyed()) window.close();
    },
  };
}
