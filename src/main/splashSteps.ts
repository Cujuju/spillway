// Startup steps and timeline normalization. Pure erasable TS: loaded unbuilt by devLaunch.mts and devSplash.mts.

/** Steps before Electron starts, run by scripts/devLaunch.mts and electron-vite. */
export const DEV_LAUNCH_STEPS = [
  { id: 'proxy', label: 'Checking proxy binary' },
  { id: 'mobile', label: 'Building mobile companion' },
  { id: 'compile', label: 'Compiling the app' },
  { id: 'vite', label: 'Starting the dev server' },
] as const;

/** Spillway's own startup steps, in order. Each ends on a real startup event. */
export const SPLASH_STEPS = [
  { id: 'app', label: 'Starting Spillway' },
  { id: 'storage', label: 'Opening storage' },
  { id: 'services', label: 'Starting services' },
  { id: 'window', label: 'Opening the window' },
  { id: 'ready', label: 'Loading data' },
] as const;

export type DevLaunchStepId = (typeof DEV_LAUNCH_STEPS)[number]['id'];
export type AppSplashStepId = (typeof SPLASH_STEPS)[number]['id'];
export type SplashStepId = DevLaunchStepId | AppSplashStepId;

export interface SplashStep {
  readonly id: SplashStepId;
  readonly label: string;
}

/** `dev`: started by scripts/devLaunch.mts, its build steps first. `app`: Electron started directly. */
export type SplashMode = 'dev' | 'app';

const DEV_MODE_STEPS: readonly SplashStep[] = [...DEV_LAUNCH_STEPS, ...SPLASH_STEPS];

export function stepsFor(mode: SplashMode): readonly SplashStep[] {
  return mode === 'dev' ? DEV_MODE_STEPS : SPLASH_STEPS;
}

/** Ms from launch start at which each step finished. */
export type SplashTimeline = Partial<Record<SplashStepId, number>>;

/** A complete, monotonic timeline of `steps` from one launch, or null. */
export function normalizeSplashTimeline(value: unknown, steps: readonly SplashStep[]): SplashTimeline | null {
  if (!value || typeof value !== 'object') return null;
  const ends = value as Record<string, unknown>;
  const out: SplashTimeline = {};
  let previous = 0;
  for (const { id } of steps) {
    const at = ends[id];
    if (typeof at !== 'number' || !Number.isFinite(at) || at < previous) return null;
    out[id] = at;
    previous = at;
  }
  return out;
}
