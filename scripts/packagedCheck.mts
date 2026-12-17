/**
 * `node scripts/packagedCheck.mts <Spillway.app> [--rosetta]`: launches a packaged macOS app on a throwaway profile and
 * checks its window, encrypted SQLite, bundled proxy and clean quit.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, closeSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ACTIVITY_QUIT_DEADLINE_MS, ACTIVITY_WORKER_CLOSE_GRACE_MS } from '../src/main/activityShutdown.ts';
import { Cdp, freePort, sleep, until } from '@cujuju/electron-demo-screenshots';
import { reportFailure } from './packagedDiagnostics.mts';

// Service stops before the activity drain and Electron's teardown after it; native quits take under 3s in total.
const QUIT_TEARDOWN_ALLOWANCE_MS = 10_000;
// The app's own quit bound. A flat 30s left 2s beyond the drain, and healthy Rosetta quits already took 17–22s.
const QUIT_TIMEOUT_MS = ACTIVITY_QUIT_DEADLINE_MS + ACTIVITY_WORKER_CLOSE_GRACE_MS + QUIT_TEARDOWN_ALLOWANCE_MS;
const SUPERVISOR_LOG = 'supervisor.log';
// Cleanup retries ride out writes still landing from processes that are exiting.
const CLEANUP_RETRIES = 5;
const CLEANUP_RETRY_DELAY_MS = 200;
const SQLITE_PLAIN_HEADER ='SQLite format 3\0';
// Rosetta translates each x64 binary on first launch: CI runners took 37s to over 60s before DevTools answered.
const ROSETTA_READY_TIMEOUT_MS = 180_000;

const [bundle, ...flags] = process.argv.slice(2);
if (!bundle || process.platform !== 'darwin') {
  console.error('usage (macOS): node scripts/packagedCheck.mts <Spillway.app> [--rosetta]');
  process.exit(2);
}
const rosetta = flags.includes('--rosetta');
const app = path.resolve(bundle);
const exe = path.join(app, 'Contents', 'MacOS', 'Spillway');
const bundledProxy = path.join(app, 'Contents', 'Resources', 'bin', 'cli-proxy-api');

/** `vmmap`'s code type: ARM64E, X86-64, or X86-64 (translated) under Rosetta. */
const codeType = (pid: number) => /Code Type:\s*(.+)/.exec(execFileSync('vmmap', ['--summary', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))?.[1]?.trim() ?? 'unknown';

const scratch = mkdtempSync(path.join(tmpdir(), 'spillway-packaged-'));
const home = path.join(scratch, 'home');
const profile = path.join(scratch, 'profile');
mkdirSync(path.join(home, 'Library', 'Application Support'), { recursive: true });
mkdirSync(profile, { recursive: true });
const proxyPort = await freePort();
const debugPort = await freePort();
// Nothing that reaches past the profile: no login item, tray icons or update checks; its own proxy port.
writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({
  general: { launchAtLogin: false, confirmQuit: false, closeToTray: false },
  proxy: { autoStart: true, port: proxyPort },
  trayIcons: { enabled: false },
  updates: { autoCheck: false },
}));

const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
// Client log locations the app reads (clientLogPaths.ts) would point past the throwaway home.
for (const name of ['ELECTRON_RUN_AS_NODE', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_HOME', 'T3_USERDATA_DIR', 'T3CODE_HOME']) delete env[name];
// The throwaway home has no login keychain; the mock keychain stands in. A prior crash makes AppKit's modal restore
// prompt block launch; HOME doesn't isolate it.
const args = [`--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`, '--use-mock-keychain', '-ApplePersistenceIgnoreState', 'YES'];
// Rosetta translates x64 code on first run: 33s to over 180s on CI. Electron as Node loads the same framework, so the
// timed launch measures the app, not translation.
if (rosetta) {
  const warmUpStarted = Date.now();
  execFileSync('/usr/bin/arch', ['-x86_64', exe, '-e', ''], { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit' });
  console.log(`packaged: Rosetta warm-up run took ${Math.round((Date.now() - warmUpStarted) / 1000)}s`);
}
const launchedAt = Date.now();
const child = rosetta ? spawn('/usr/bin/arch', ['-x86_64', exe, ...args], { env, stdio: 'inherit' }) : spawn(exe, args, { env, stdio: 'inherit' });
const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
const gone = () => (child.exitCode === null && child.signalCode === null ? null : `the app exited (${child.exitCode ?? child.signalCode})`);

// Undefined keeps the native startup budget.
const readyTimeoutMs = rosetta ? ROSETTA_READY_TIMEOUT_MS : undefined;
// Printed on failure: says whether the proxy was still starting, crashed, or never launched.
let lastProxyStatus: unknown = null;
let cdp: Cdp | undefined;

try {
  const page = await Cdp.mainWindow(debugPort, gone, readyTimeoutMs);
  cdp = page;
  const elapsed = () => `${((Date.now() - launchedAt) / 1000).toFixed(1)}s`;
  console.log(`packaged: window target after ${elapsed()}`);
  await until('the page navigation', () => page.eval<number>(`document.querySelectorAll('button.nav-btn').length`).then((n) => n || null), gone, readyTimeoutMs);
  console.log(`packaged: page navigation after ${elapsed()}`);
  const days = await until('the activity database', () => page.eval<unknown[]>('window.api.activityDaySummaries("all")'), gone, readyTimeoutMs);
  const db = path.join(profile, 'activity.db');
  if (!existsSync(db)) throw new Error('activity.db was not created');
  const header = Buffer.alloc(16);
  const fd = openSync(db, 'r');
  readSync(fd, header, 0, 16, 0);
  closeSync(fd);
  if (header.toString('latin1') === SQLITE_PLAIN_HEADER) throw new Error('activity.db is not encrypted');
  const status = await until('the bundled proxy', () => page.eval<{ state: string; pid: number | null; executablePath: string | null; build: unknown }>('window.api.proxyStatus()')
    .then((s) => { lastProxyStatus = s; return s.state === 'running' ? s : null; }), gone, readyTimeoutMs);
  if (status.executablePath !== bundledProxy) throw new Error(`proxy ran from ${status.executablePath}, not the bundle`);
  const reply = await fetch(`http://127.0.0.1:${proxyPort}/v1/models`);
  page.close();
  // Under arch(1) the child is the app itself: arch execs it.
  console.log(`packaged: app pid ${child.pid} ${codeType(child.pid!)}; proxy pid ${status.pid} ${codeType(status.pid!)}`);
  console.log(`packaged: window ok; encrypted activity.db opened (${days.length} days); bundled proxy running, HTTP ${reply.status} on port ${proxyPort}`);

  const quitStarted = Date.now();
  child.kill('SIGTERM');
  const quit = await Promise.race([exited.then(() => true), sleep(QUIT_TIMEOUT_MS).then(() => false)]);
  if (!quit) {
    // Timestamped proxy stop steps: names the slow part of the quit.
    const log = readdirSync(profile, { recursive: true, encoding: 'utf8' }).find((f) => path.basename(f) === SUPERVISOR_LOG);
    if (log) console.error(`packaged: ${SUPERVISOR_LOG}\n${readFileSync(path.join(profile, log), 'utf8')}`);
    throw new Error(`the app did not quit within ${QUIT_TIMEOUT_MS / 1000}s`);
  }
  // A crash during teardown still ends the process; only exit 0 is a clean quit.
  if (child.exitCode !== 0) throw new Error(`the app quit with ${child.exitCode ?? child.signalCode}, not 0`);
  let proxyAlive = true;
  try { process.kill(status.pid!, 0); } catch { proxyAlive = false; }
  if (proxyAlive) throw new Error(`the proxy (pid ${status.pid}) outlived the app`);
  console.log(`packaged: ok, ${path.basename(path.dirname(app))}${rosetta ? ' under Rosetta' : ''} quit in ${((Date.now() - quitStarted) / 1000).toFixed(1)}s and stopped its proxy`);
} catch (err) {
  if (lastProxyStatus) console.error(`packaged: last proxy status ${JSON.stringify(lastProxyStatus)}`);
  // Outside the scratch folder, which the finally block deletes. CI uploads PACKAGED_DIAGNOSTICS_DIR.
  const out = process.env.PACKAGED_DIAGNOSTICS_DIR ?? mkdtempSync(path.join(tmpdir(), 'spillway-packaged-diagnostics-'));
  await reportFailure({ cdp, pid: child.pid, alive: gone() === null, since: launchedAt, out: path.join(out, path.basename(path.dirname(app))) });
  if (child.exitCode === null) child.kill('SIGKILL');
  throw err;
} finally {
  await Promise.race([exited, sleep(5_000)]);
  // A killed app's helpers and proxy may still be writing; a leftover temp folder must not replace the real failure.
  try { rmSync(scratch, { recursive: true, force: true, maxRetries: CLEANUP_RETRIES, retryDelay: CLEANUP_RETRY_DELAY_MS }); } catch (err) {
    console.warn(`packaged: left ${scratch} behind: ${err instanceof Error ? err.message : String(err)}`);
  }
}
