// Vite's side of a dev launch (scripts/devLaunch.mts): records compile and dev-server steps and receives devSplash's handle.
import type { Plugin } from 'vite';
import {
  DEV_LAUNCH_ENV,
  isDevSplashWindowMessage,
  parseDevLaunch,
  type DevStepMessage,
} from './devLaunch.ts';
import type { DevLaunchStepId } from './splashSteps.ts';

const LISTENING = Symbol.for('spillway.devLaunchListening');
type GlobalFlags = { [LISTENING]?: boolean };

/** Records a finished build step in the env Electron inherits and notifies devLaunch.mts. Once per step. */
export function markDevLaunchStep(id: DevLaunchStepId): void {
  const launch = parseDevLaunch(process.env[DEV_LAUNCH_ENV]);
  if (!launch || launch.done[id] !== undefined) return;
  const at = Date.now();
  launch.done[id] = at;
  process.env[DEV_LAUNCH_ENV] = JSON.stringify(launch);
  const message: DevStepMessage = { type: 'spillway:dev-step', id, at };
  process.send?.(message);
}

/** Receives devSplash's window handle so Electron inherits it before startElectron runs. */
export function listenForDevSplashWindow(): void {
  const flags = globalThis as GlobalFlags;
  if (flags[LISTENING] || !process.send) return;
  flags[LISTENING] = true;
  process.on('message', (message: unknown) => {
    const launch = parseDevLaunch(process.env[DEV_LAUNCH_ENV]);
    if (!launch || !isDevSplashWindowMessage(message)) return;
    launch.splashWindowId = message.id;
    process.env[DEV_LAUNCH_ENV] = JSON.stringify(launch);
  });
}

/** Clears dev-launch env on a watch-mode file edit (never during initial worker sub-builds). */
export function devLaunchMainPlugin(): Plugin {
  return {
    name: 'spillway-dev-launch-main',
    watchChange() {
      delete process.env[DEV_LAUNCH_ENV];
    },
  };
}

/** Marks `compile` once preload finishes right after main in electron-vite's startup sequence. */
export function devLaunchPreloadPlugin(): Plugin {
  return {
    name: 'spillway-dev-launch-preload',
    closeBundle() {
      markDevLaunchStep('compile');
    },
  };
}

/** Marks `vite` once the renderer dev server is listening. */
export function devLaunchRendererPlugin(): Plugin {
  return {
    name: 'spillway-dev-launch-renderer',
    apply: 'serve',
    configureServer(server) {
      server.httpServer?.once('listening', () => markDevLaunchStep('vite'));
    },
  };
}
