// `pnpm dev`: opens the boot splash before building proxy, mobile companion and app bundles, then starts electron-vite.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  DEV_LAUNCH_ENV,
  isDevSplashWindowMessage,
  isDevStepMessage,
  type DevLaunch,
  type DevStepMessage,
} from '../src/main/devLaunch.ts';
import type { DevLaunchStepId } from '../src/main/splashSteps.ts';

const HANDOFF_TOKEN_BYTES = 32;

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const electron = require('electron') as string;
const viteBin = path.join(path.dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');
const electronViteBin = path.join(path.dirname(require.resolve('electron-vite/package.json')), 'bin', 'electron-vite.js');

// Inherited from Electron-hosted shells, this would make Electron run as plain Node.
const { ELECTRON_RUN_AS_NODE: _asNode, ...env } = process.env;

function tokenMatches(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const actual = Buffer.from(header.slice('Bearer '.length), 'utf8');
  const target = Buffer.from(expected, 'utf8');
  return actual.length === target.length && timingSafeEqual(actual, target);
}

/** Loopback handoff server so Electron (spawned by electron-vite without IPC) can close devSplash and query its handle. */
async function startHandoffServer(
  getWindowId: () => string | undefined,
  onSplashShown: () => void,
): Promise<{ url: string; token: string; close: () => void }> {
  const token = randomBytes(HANDOFF_TOKEN_BYTES).toString('hex');
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!tokenMatches(req.headers.authorization, token)) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === 'GET' && req.url === '/window') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: getWindowId() ?? null }));
      return;
    }
    if (req.method === 'POST' && req.url === '/splash-shown') {
      res.writeHead(204).end();
      onSplashShown();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('dev-launch handoff server did not bind a TCP port');
  let closed = false;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    token,
    close: () => {
      if (closed) return;
      closed = true;
      server.close();
    },
  };
}

let splash: ChildProcess | null = null;
let electronVite: ChildProcess | null = null;
let handoffClose: (() => void) | null = null;

const closeSplash = (): void => {
  handoffClose?.();
  if (splash && splash.exitCode === null && !splash.killed) splash.kill();
};

const launch: DevLaunch = { start: Math.round(performance.timeOrigin), done: {} };
const handoff = await startHandoffServer(() => launch.splashWindowId, closeSplash);
handoffClose = handoff.close;
launch.handoff = { url: handoff.url, token: handoff.token };

splash = spawn(electron, [path.join(root, 'scripts', 'devSplash.mts')], {
  cwd: root,
  stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  env: { ...env, [DEV_LAUNCH_ENV]: JSON.stringify(launch) },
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
    child.on('error', (err) => {
      console.error(`[dev-launch] ${args[0]} failed to start:`, err);
      resolve(1);
    });
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });

const exitWith = (code: number): never => {
  closeSplash();
  process.exit(code);
};
process.on('SIGINT', () => exitWith(130));
process.on('SIGTERM', () => exitWith(143));

const proxyCode = await runNode([path.join(root, 'scripts', 'build-proxy.mjs'), '--dev']);
if (proxyCode !== 0) exitWith(proxyCode);
const nativeCode = await runNode([path.join(root, 'scripts', 'build-native.mjs')]);
if (nativeCode !== 0) exitWith(nativeCode);
finish('proxy');

const transportCode = await runNode([path.join(root, 'scripts', 'build-mobile-transport.mjs')]);
if (transportCode !== 0) exitWith(transportCode);
const mobileWebCode = await runNode([viteBin, 'build', '--config', 'mobile/vite.config.ts', '--outDir', '../out/mobile-ui', '--emptyOutDir']);
if (mobileWebCode !== 0) exitWith(mobileWebCode);
finish('mobile');

const extraArgs = process.argv.slice(2);
electronVite = spawn(process.execPath, [electronViteBin, 'dev', ...extraArgs], {
  cwd: root,
  stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  env: { ...env, [DEV_LAUNCH_ENV]: JSON.stringify(launch) },
});
electronVite.on('message', (message: unknown) => {
  if (isDevStepMessage(message)) finish(message.id, message.at);
});
electronVite.on('error', (err) => {
  console.error('[dev-launch] electron-vite failed to start:', err);
  exitWith(1);
});
electronVite.on('exit', (code, signal) => exitWith(code ?? (signal ? 1 : 0)));
