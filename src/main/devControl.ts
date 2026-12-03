import { app } from 'electron';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { appPaths } from './paths';
import { armProxyHandoff } from './quit';
import { writeFileAtomic } from './settingsStore';

const DEV_CONTROL_TOKEN_BYTES = 32;
const DEV_CONTROL_FILE_MODE = 0o600;
const LOOPBACK = '127.0.0.1';

let server: Server | null = null;

function tokenMatches(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const actual = Buffer.from(header.slice('Bearer '.length), 'utf8');
  const target = Buffer.from(expected, 'utf8');
  return actual.length === target.length && timingSafeEqual(actual, target);
}

/**
 * Starts a loopback-only control server in unpackaged dev builds so `pnpm dev --restart`
 * can ask the running dev Electron instance to hand off its proxy and exit cleanly.
 */
export async function startDevControl(): Promise<void> {
  if (app.isPackaged || server) return;
  const token = randomBytes(DEV_CONTROL_TOKEN_BYTES).toString('hex');
  const next = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!tokenMatches(req.headers.authorization, token)) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === 'POST' && req.url === '/handoff-quit') {
      res.writeHead(204).end();
      armProxyHandoff();
      app.quit();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    next.once('error', reject);
    next.listen(0, LOOPBACK, () => resolve());
  });
  const addr = next.address();
  if (!addr || typeof addr === 'string') {
    next.close();
    return;
  }
  server = next;
  writeFileAtomic(
    appPaths.devControlFile,
    JSON.stringify({ url: `http://${LOOPBACK}:${addr.port}`, pid: process.pid, token }),
    { mode: DEV_CONTROL_FILE_MODE },
  );
}

/** Stops the dev control server and deletes `dev-control.json` if it still belongs to this PID. */
export function stopDevControl(): void {
  if (server) {
    const active = server;
    server = null;
    active.close();
    active.closeAllConnections?.();
  }
  if (app.isPackaged) return;
  try {
    const parsed = JSON.parse(readFileSync(appPaths.devControlFile, 'utf8')) as { pid?: unknown };
    if (parsed.pid === process.pid) rmSync(appPaths.devControlFile, { force: true });
  } catch { /* Missing or already replaced by the next dev instance. */ }
}
