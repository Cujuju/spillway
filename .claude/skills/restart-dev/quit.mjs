// Asks the running dev app to quit through window.api.quit() over its live DevToolsActivePort endpoint.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEV_APP_NAME = 'Spillway Dev';
const ACTIVE_PORT_FILE = 'DevToolsActivePort';
const LOOPBACK_HOST = '127.0.0.1';
const MAX_TCP_PORT = 65_535;
const FETCH_TIMEOUT_MS = 2_000;
const REPLY_TIMEOUT_MS = 3_000;
const PORT_RE = /^[1-9]\d*$/;
const BROWSER_WS_PREFIX = '/devtools/browser/';

/** Default Electron `userData` directory for Spillway Dev. */
export function defaultDevUserDataDir(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', DEV_APP_NAME);
  if (platform === 'win32') return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), DEV_APP_NAME);
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), DEV_APP_NAME);
}

/** Parses a fixed TCP port `1..65535`; returns null for 0, blank, or invalid input. */
export function parseFixedPort(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!PORT_RE.test(trimmed)) return null;
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 1 && port <= MAX_TCP_PORT ? port : null;
}

/** Reads `<userData>/DevToolsActivePort`, returning `{ port, browserWsPath }` or null. */
export function readDevToolsActivePort(userDataDir) {
  let content;
  try {
    content = readFileSync(path.join(userDataDir, ACTIVE_PORT_FILE), 'utf8');
  } catch {
    return null;
  }
  const [portLine, wsLine] = content.split(/\r?\n/);
  const port = parseFixedPort(portLine);
  if (port === null) return null;
  const trimmedWs = wsLine?.trim() ?? '';
  const browserWsPath = trimmedWs.startsWith(BROWSER_WS_PREFIX) ? trimmedWs : null;
  return { port, browserWsPath };
}

/** Builds deduplicated CDP candidates: DevToolsActivePort first, then explicit env overrides. */
export function collectCdpCandidates(userDataDir, env = process.env) {
  const candidates = [];
  const seen = new Set();
  const add = (port, browserWsPath, source) => {
    if (port === null || seen.has(port)) return;
    seen.add(port);
    candidates.push({ port, browserWsPath, source });
  };
  const active = readDevToolsActivePort(userDataDir);
  if (active) add(active.port, active.browserWsPath, path.join(userDataDir, ACTIVE_PORT_FILE));
  add(parseFixedPort(env.SPILLWAY_CDP_PORT), null, 'SPILLWAY_CDP_PORT');
  add(parseFixedPort(env.REMOTE_DEBUGGING_PORT), null, 'REMOTE_DEBUGGING_PORT');
  return candidates;
}

function isMainWindowTarget(target) {
  if (!target || target.type !== 'page' || typeof target.url !== 'string' || typeof target.webSocketDebuggerUrl !== 'string') {
    return false;
  }
  try {
    return new URL(target.url).pathname.endsWith('/index.html');
  } catch {
    return false;
  }
}

async function fetchJson(url, fetchImpl) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }).catch(() => null);
  if (!res?.ok) return null;
  return res.json().catch(() => null);
}

/** Finds the first live candidate whose CDP endpoint matches DevToolsActivePort and exposes index.html. */
export async function findLiveMainWindow(candidates, fetchImpl = fetch) {
  for (const candidate of candidates) {
    const baseUrl = `http://${LOOPBACK_HOST}:${candidate.port}`;
    if (candidate.browserWsPath) {
      const version = await fetchJson(`${baseUrl}/json/version`, fetchImpl);
      if (typeof version?.webSocketDebuggerUrl !== 'string') continue;
      let actualPath = '';
      try {
        actualPath = new URL(version.webSocketDebuggerUrl).pathname;
      } catch {
        continue;
      }
      if (actualPath !== candidate.browserWsPath) continue;
    }
    const targets = await fetchJson(`${baseUrl}/json/list`, fetchImpl);
    const page = Array.isArray(targets) ? targets.find(isMainWindowTarget) : null;
    if (page) return { port: candidate.port, page };
  }
  return null;
}

export function resolveUserDataDir(argv = process.argv.slice(2), platform = process.platform, env = process.env, home = homedir()) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--user-data-dir=')) {
      const value = arg.slice('--user-data-dir='.length);
      if (value) return path.resolve(value);
    } else if (arg === '--user-data-dir' && argv[i + 1]) {
      return path.resolve(argv[i + 1]);
    }
  }
  return defaultDevUserDataDir(platform, env, home);
}

async function main() {
  const userDataDir = resolveUserDataDir();
  const candidates = collectCdpCandidates(userDataDir);
  const found = await findLiveMainWindow(candidates);
  if (!found) {
    const tried = candidates.length ? ` (tried ports: ${candidates.map((c) => c.port).join(', ')})` : '';
    console.error(`No live Spillway Dev window found via ${path.join(userDataDir, ACTIVE_PORT_FILE)}${tried}; restart-dev.ps1 force-stops the app after its grace period.`);
    process.exit(1);
  }
  const ws = new WebSocket(found.page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DevTools WebSocket open timed out')), REPLY_TIMEOUT_MS);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = (err) => { clearTimeout(timer); reject(err); };
  });
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'window.api.quit(), "quit sent"' } }));
  const reply = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), REPLY_TIMEOUT_MS);
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data));
      if (msg.id !== 1) return;
      clearTimeout(timer);
      resolve(msg);
    };
    ws.onclose = () => { clearTimeout(timer); resolve(null); };
  });
  ws.close();
  const value = reply?.result?.result?.value;
  console.log(value ?? `No reply: ${JSON.stringify(reply?.result ?? reply)}`);
  process.exit(value ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
