// `pnpm dev`: opens the boot splash before building proxy, mobile companion and app bundles, then starts electron-vite.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEV_LAUNCH_ENV,
  DEV_SPLASH_FLAG,
  isDevSplashWindowMessage,
  isDevStepMessage,
  type DevLaunch,
  type DevStepMessage,
} from '../src/main/devLaunch.ts';
import {
  createShutdownController,
  defaultDevUserDataDir,
  DEV_SPLASH_DIR_PREFIX,
  DEV_SPLASH_MAX_AFTER_VITE_MS,
  pruneStaleSplashDirs,
  requestDevHandoffExit,
  startHandoffServer,
} from '../src/main/devLaunchSupervisor.ts';
import type { DevLaunchStepId } from '../src/main/splashSteps.ts';

const CLEANUP_RETRIES = 5;
const CLEANUP_RETRY_DELAY_MS = 100;

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const electron = require('electron') as string;
const viteBin = path.join(path.dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');
const electronViteBin = path.join(path.dirname(require.resolve('electron-vite/package.json')), 'bin', 'electron-vite.js');

// Inherited from Electron-hosted shells, this would make Electron run as plain Node.
const { ELECTRON_RUN_AS_NODE: _asNode, ...env } = process.env;

pruneStaleSplashDirs(tmpdir());

let splash: ChildProcess | null = null;
let buildChild: ChildProcess | null = null;
let electronVite: ChildProcess | null = null;
let handoffClose: (() => void) | null = null;
let splashUserData: string | null = null;
let splashMaxTimer: ReturnType<typeof setTimeout> | null = null;

const clearSplashMaxTimer = (): void => {
  if (splashMaxTimer !== null) {
    clearTimeout(splashMaxTimer);
    splashMaxTimer = null;
  }
};

const cleanupSplashDir = (): void => {
  const dir = splashUserData;
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: CLEANUP_RETRIES, retryDelay: CLEANUP_RETRY_DELAY_MS });
  } catch {
    // Chromium may release cache handles slightly after kill; pruneStaleSplashDirs sweeps leftovers later.
  }
};

const shutdown = createShutdownController({
  getSplash: () => splash,
  getBuildChild: () => buildChild,
  getElectronVite: () => electronVite,
  closeHandoff: () => {
    clearSplashMaxTimer();
    handoffClose?.();
  },
  cleanupSplashDir,
  exit: (code) => process.exit(code),
});

const launch: DevLaunch = { start: Math.round(performance.timeOrigin), done: {} };
const handoff = await startHandoffServer(() => launch.splashWindowId, shutdown.closeSplash);
handoffClose = handoff.close;
launch.handoff = { url: handoff.url, token: handoff.token };

// Create only after the handoff server binds so a listen error never leaves an empty temp folder.
splashUserData = mkdtempSync(path.join(tmpdir(), DEV_SPLASH_DIR_PREFIX));
splash = spawn(electron, [path.join(root, 'scripts', 'devSplash.mts'), DEV_SPLASH_FLAG, `--user-data-dir=${splashUserData}`], {
  cwd: root,
  stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  env: { ...env, [DEV_LAUNCH_ENV]: JSON.stringify(launch) },
});
splash.once('exit', () => {
  clearSplashMaxTimer();
  cleanupSplashDir();
});
splash.on('error', (err) => console.error('[dev-launch] splash failed to start (continuing without it):', err));
splash.on('message', (message: unknown) => {
  if (!isDevSplashWindowMessage(message)) return;
  launch.splashWindowId = message.id;
  if (electronVite?.connected) electronVite.send(message);
});

const finish = (id: DevLaunchStepId, at = Date.now()): void => {
  launch.done[id] = at;
  const message: DevStepMessage = { type: 'spillway:dev-step', id, at };
  if (splash?.connected) splash.send(message);
};

const runNode = (args: string[]): Promise<number> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit', env });
    buildChild = child;
    child.on('error', (err) => {
      if (buildChild === child) buildChild = null;
      console.error(`[dev-launch] ${args[0]} failed to start:`, err);
      resolve(1);
    });
    child.on('exit', (code, signal) => {
      if (buildChild === child) buildChild = null;
      resolve(code ?? (signal ? 1 : 0));
    });
  });

process.on('SIGINT', () => shutdown.onSignal('SIGINT'));
process.on('SIGTERM', () => shutdown.onSignal('SIGTERM'));

const proxyCode = await runNode([path.join(root, 'scripts', 'build-proxy.mjs'), '--dev']);
if (proxyCode !== 0) shutdown.onExit(proxyCode);
const nativeCode = await runNode([path.join(root, 'scripts', 'build-native.mjs')]);
if (nativeCode !== 0) shutdown.onExit(nativeCode);
finish('proxy');

const transportCode = await runNode([path.join(root, 'scripts', 'build-mobile-transport.mjs')]);
if (transportCode !== 0) shutdown.onExit(transportCode);
const mobileWebCode = await runNode([viteBin, 'build', '--config', 'mobile/vite.config.ts', '--outDir', '../out/mobile-ui', '--emptyOutDir']);
if (mobileWebCode !== 0) shutdown.onExit(mobileWebCode);
finish('mobile');

const rawArgs = process.argv.slice(2);
const restartExisting = rawArgs.includes('--restart') || process.env.SPILLWAY_DEV_HANDOFF === '1';
const extraArgs = rawArgs.filter((arg) => arg !== '--restart');
const userDataSwitch = extraArgs.find((arg) => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);

if (restartExisting) {
  const controlFile = path.join(userDataSwitch ? path.resolve(userDataSwitch) : defaultDevUserDataDir(), 'dev-control.json');
  const result = await requestDevHandoffExit(controlFile);
  if (result === 'timeout') {
    console.error('[dev-launch] running Spillway Dev instance did not exit in time for handoff restart');
    shutdown.onExit(1);
  }
}

electronVite = spawn(process.execPath, [electronViteBin, 'dev', ...extraArgs], {
  cwd: root,
  stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  env: { ...env, [DEV_LAUNCH_ENV]: JSON.stringify(launch) },
});
// Cap devSplash lifetime after electron-vite starts in case the app never sends /splash-shown.
splashMaxTimer = setTimeout(() => {
  splashMaxTimer = null;
  shutdown.closeSplash();
}, DEV_SPLASH_MAX_AFTER_VITE_MS);
splashMaxTimer.unref?.();

electronVite.on('message', (message: unknown) => {
  if (isDevStepMessage(message)) finish(message.id, message.at);
});
electronVite.on('error', (err) => {
  console.error('[dev-launch] electron-vite failed to start:', err);
  shutdown.onExit(1);
});
electronVite.on('exit', (code, signal) => shutdown.onExit(code ?? (signal ? 1 : 0)));
