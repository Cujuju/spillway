// Dev launcher handoff contract (scripts/devLaunch.mts -> electron-vite -> Electron). Pure erasable TS.
import { DEV_LAUNCH_STEPS, type DevLaunchStepId, type SplashTimeline } from './splashSteps.ts';

/** Env var carrying the launch so far: JSON `DevLaunch`. Set by devLaunch.mts, extended by Vite, read by the app. */
export const DEV_LAUNCH_ENV = 'SPILLWAY_DEV_LAUNCH';

/** CLI flag marking the launcher's helper Electron process so dev-launch.ps1 never treats it as the tray-hidden app. */
export const DEV_SPLASH_FLAG = '--dev-splash';

/** IPC message, electron-vite -> devLaunch.mts -> devSplash: a build step finished. */
export interface DevStepMessage {
  type: 'spillway:dev-step';
  id: DevLaunchStepId;
  /** Epoch ms. */
  at: number;
}

/** IPC message, devSplash -> devLaunch.mts -> electron-vite: splash window handle for z-order handoff. */
export interface DevSplashWindowMessage {
  type: 'spillway:dev-splash-window';
  /** BrowserWindow.getMediaSourceId(): `window:<handle>:<id>`. */
  id: string;
}

/** Loopback endpoint served by devLaunch.mts while devSplash is open (electron-vite spawns Electron without IPC). */
export interface DevLaunchHandoff {
  url: string;
  token: string;
}

/** The dev launch state passed down through `DEV_LAUNCH_ENV`. */
export interface DevLaunch {
  start: number;
  done: Partial<Record<DevLaunchStepId, number>>;
  /** The launcher's splash window media source id, once shown. */
  splashWindowId?: string;
  handoff?: DevLaunchHandoff;
}

const MEDIA_SOURCE_ID_RE = /^window:\d+:\d+$/;
const LOOPBACK_URL_RE = /^http:\/\/127\.0\.0\.1:\d+$/;
const HANDOFF_TOKEN_RE = /^[0-9a-f]{32,128}$/;

export function isDevSplashWindowMessage(value: unknown): value is DevSplashWindowMessage {
  const m = value as Partial<DevSplashWindowMessage> | null;
  return !!m && m.type === 'spillway:dev-splash-window' && typeof m.id === 'string' && MEDIA_SOURCE_ID_RE.test(m.id);
}

const DEV_STEP_IDS: ReadonlySet<string> = new Set(DEV_LAUNCH_STEPS.map((step) => step.id));

export function isDevLaunchStepId(value: unknown): value is DevLaunchStepId {
  return typeof value === 'string' && DEV_STEP_IDS.has(value);
}

export function isDevStepMessage(value: unknown): value is DevStepMessage {
  const m = value as Partial<DevStepMessage> | null;
  return !!m && m.type === 'spillway:dev-step' && isDevLaunchStepId(m.id) && typeof m.at === 'number' && Number.isFinite(m.at);
}

function parseHandoff(value: unknown): DevLaunchHandoff | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const h = value as { url?: unknown; token?: unknown };
  if (typeof h.url !== 'string' || !LOOPBACK_URL_RE.test(h.url)) return undefined;
  if (typeof h.token !== 'string' || !HANDOFF_TOKEN_RE.test(h.token)) return undefined;
  return { url: h.url, token: h.token };
}

/** Parses `DEV_LAUNCH_ENV`; null when absent or malformed (the app then times itself from its own start). */
export function parseDevLaunch(raw: string | undefined): DevLaunch | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { start?: unknown; done?: unknown; splashWindowId?: unknown; handoff?: unknown };
    if (typeof value.start !== 'number' || !Number.isFinite(value.start)) return null;
    const done: DevLaunch['done'] = {};
    if (value.done && typeof value.done === 'object') {
      for (const [id, at] of Object.entries(value.done)) {
        if (isDevLaunchStepId(id) && typeof at === 'number' && Number.isFinite(at)) done[id] = at;
      }
    }
    const launch: DevLaunch = { start: value.start, done };
    if (typeof value.splashWindowId === 'string' && MEDIA_SOURCE_ID_RE.test(value.splashWindowId)) {
      launch.splashWindowId = value.splashWindowId;
    }
    const handoff = parseHandoff(value.handoff);
    if (handoff) launch.handoff = handoff;
    return launch;
  } catch {
    return null;
  }
}

/** Finished dev steps as ms elapsed from the launcher's start. */
export function devLaunchTimeline(launch: DevLaunch): SplashTimeline {
  const out: SplashTimeline = {};
  for (const [id, at] of Object.entries(launch.done) as [DevLaunchStepId, number][]) {
    out[id] = Math.max(0, at - launch.start);
  }
  return out;
}
