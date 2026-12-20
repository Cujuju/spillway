import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import { INVOKE, SEND } from '@shared/ipcChannels';
import type { HourCycle } from '@shared/timeFormat';
import type { Handlers } from './ipcHandlers';

export const DEFAULT_WEB_HOST = '127.0.0.1';
/** Adjacent to the mobile server's 47330 so both Spillway listeners stay grouped. */
export const DEFAULT_WEB_PORT = 47331;
export const SSE_HEARTBEAT_MS = 25_000;
export const SESSION_COOKIE_NAME = 'spillway_session';
export const MAX_RPC_BODY_BYTES = 10 * 1024 * 1024;
const SESSION_TOKEN_BYTES = 32;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

export interface WebServerOptions {
  host?: string;
  port?: number;
  staticDir: string;
  handlers: Handlers;
  getAccessToken: () => string;
  platform?: string;
  hourCycle?: HourCycle;
  onQuit?: () => void;
}

export interface WebServer {
  start(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
  broadcast(channel: string, payload: unknown): void;
  revokeAllSessions(): void;
}

class PayloadTooLargeError extends Error {
  constructor() { super('Request body too large'); }
}

function tokensEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  return aBuf.length > 0 && aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf);
}

function parseSessionCookie(header: string | undefined): string | null {
  if (!header) return null;
  const prefix = `${SESSION_COOKIE_NAME}=`;
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const value = trimmed.slice(prefix.length).trim();
      return value || null;
    }
  }
  return null;
}

function parseBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

function isSecureRequest(req: IncomingMessage): boolean {
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim().toLowerCase();
  return proto === 'https' || Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

function cookieHeader(value: string, secure: boolean, maxAge?: number): string {
  const parts = [`${SESSION_COOKIE_NAME}=${value}`, 'HttpOnly', 'SameSite=Strict', 'Path=/'];
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(payload);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > MAX_RPC_BODY_BYTES) {
        settled = true;
        req.destroy();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new SyntaxError('Invalid JSON body')); }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function isRegularFile(filePath: string): boolean {
  try { return statSync(filePath).isFile(); } catch { return false; }
}

/** Authenticated HTTP + SSE server serving Spillway's RPC API and built renderer UI. */
export function createWebServer(options: WebServerOptions): WebServer {
  const host = options.host ?? DEFAULT_WEB_HOST;
  const port = options.port ?? DEFAULT_WEB_PORT;
  const rootDir = path.resolve(options.staticDir);
  const platform = options.platform ?? process.platform;
  const hourCycle = options.hourCycle ?? null;
  const sessions = new Set<string>();
  const sseClients = new Set<ServerResponse>();
  let server: Server | null = null;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const isAuthenticated = (req: IncomingMessage): boolean => {
    const cookie = parseSessionCookie(req.headers.cookie);
    if (cookie && sessions.has(cookie)) return true;
    const bearer = parseBearerToken(req.headers.authorization);
    return bearer !== null && tokensEqual(bearer, options.getAccessToken());
  };

  function serveStatic(req: IncomingMessage, res: ServerResponse, rawPath: string): void {
    let decoded: string;
    try { decoded = decodeURIComponent(rawPath); } catch { return sendJson(res, 400, { error: { message: 'Invalid path' } }); }
    if (decoded.includes('\0') || decoded.includes('\\')) return sendJson(res, 400, { error: { message: 'Invalid path' } });
    if (decoded.split('/').some((seg) => seg === '..')) return sendJson(res, 403, { error: { message: 'Forbidden' } });

    const rel = decoded.replace(/^\/+/, '');
    const candidate = rel ? path.resolve(rootDir, rel) : path.join(rootDir, 'index.html');
    if (candidate !== rootDir && !candidate.startsWith(rootDir + path.sep)) {
      return sendJson(res, 403, { error: { message: 'Forbidden' } });
    }

    let file = isRegularFile(candidate) ? candidate : path.join(rootDir, 'index.html');
    if (!isRegularFile(file)) return sendJson(res, 404, { error: { message: 'Not found' } });

    const mime = MIME_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': mime, 'x-content-type-options': 'nosniff' });
    if (req.method === 'HEAD') { res.end(); return; }
    createReadStream(file).on('error', () => { if (!res.headersSent) res.writeHead(500); res.end(); }).pipe(res);
  }

  async function handleLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: unknown;
    try { body = await readJsonBody(req); } catch (err) {
      return sendJson(res, err instanceof PayloadTooLargeError ? 413 : 400, { error: { message: (err as Error).message } });
    }
    const token = typeof (body as { token?: unknown })?.token === 'string' ? (body as { token: string }).token : '';
    if (!tokensEqual(token, options.getAccessToken())) {
      return sendJson(res, 401, { error: { message: 'Invalid access token' } });
    }
    const session = randomBytes(SESSION_TOKEN_BYTES).toString('base64url');
    sessions.add(session);
    sendJson(res, 200, { authenticated: true }, { 'set-cookie': cookieHeader(session, isSecureRequest(req)) });
  }

  function handleLogout(req: IncomingMessage, res: ServerResponse): void {
    const cookie = parseSessionCookie(req.headers.cookie);
    if (cookie) sessions.delete(cookie);
    sendJson(res, 200, { authenticated: false }, { 'set-cookie': cookieHeader('', isSecureRequest(req), 0) });
  }

  async function handleRpc(req: IncomingMessage, res: ServerResponse, method: string): Promise<void> {
    if (!Object.hasOwn(INVOKE, method)) {
      return sendJson(res, 400, { error: { message: `Unknown RPC method: ${method}` } });
    }
    let body: unknown;
    try { body = await readJsonBody(req); } catch (err) {
      return sendJson(res, err instanceof PayloadTooLargeError ? 413 : 400, { error: { message: (err as Error).message } });
    }
    const args = (body as { args?: unknown })?.args;
    if (args !== undefined && !Array.isArray(args)) {
      return sendJson(res, 400, { error: { message: 'RPC args must be an array' } });
    }
    const handler = options.handlers[method as keyof typeof INVOKE] as (...a: unknown[]) => unknown;
    try {
      const result = await handler(...(args ?? []));
      sendJson(res, 200, { result });
    } catch (err) {
      sendJson(res, 500, { error: { message: err instanceof Error ? err.message : String(err) } });
    }
  }

  function handleSend(res: ServerResponse, method: string): void {
    if (!Object.hasOwn(SEND, method)) {
      return sendJson(res, 400, { error: { message: `Unknown send method: ${method}` } });
    }
    if (method === 'quit') options.onQuit?.();
    sendJson(res, 200, { ok: true });
  }

  function handleEvents(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders();
    sseClients.add(res);
    req.on('close', () => { sseClients.delete(res); });
  }

  async function onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawPath = (req.url ?? '/').split(/[?#]/, 1)[0] ?? '/';
    const method = req.method ?? 'GET';

    if (rawPath === '/api/auth/login' && method === 'POST') return handleLogin(req, res);
    if (rawPath === '/api/auth/logout' && method === 'POST') return handleLogout(req, res);
    if (rawPath === '/api/auth/status' && method === 'GET') {
      return isAuthenticated(req)
        ? sendJson(res, 200, { authenticated: true, platform, hourCycle, isWeb: true })
        : sendJson(res, 200, { authenticated: false });
    }

    if (rawPath.startsWith('/api/rpc/') && method === 'POST') {
      if (!isAuthenticated(req)) return sendJson(res, 401, { error: { message: 'Unauthorized' } });
      return handleRpc(req, res, rawPath.slice('/api/rpc/'.length));
    }
    if (rawPath.startsWith('/api/send/') && method === 'POST') {
      if (!isAuthenticated(req)) return sendJson(res, 401, { error: { message: 'Unauthorized' } });
      return handleSend(res, rawPath.slice('/api/send/'.length));
    }
    if (rawPath === '/api/events' && method === 'GET') {
      if (!isAuthenticated(req)) return sendJson(res, 401, { error: { message: 'Unauthorized' } });
      return handleEvents(req, res);
    }
    if (rawPath.startsWith('/api/')) return sendJson(res, 404, { error: { message: 'Not found' } });

    if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: { message: 'Method not allowed' } });
    serveStatic(req, res, rawPath);
  }

  return {
    start() {
      return new Promise((resolve, reject) => {
        server = createServer((req, res) => {
          void onRequest(req, res).catch((err) => {
            if (!res.headersSent) sendJson(res, 500, { error: { message: err instanceof Error ? err.message : String(err) } });
            else res.end();
          });
        });
        server.once('error', reject);
        server.listen(port, host, () => {
          server!.off('error', reject);
          const addr = server!.address();
          const boundPort = typeof addr === 'object' && addr ? addr.port : port;
          heartbeat = setInterval(() => {
            for (const client of sseClients) {
              if (!client.destroyed && !client.writableEnded) client.write(': heartbeat\n\n');
            }
          }, SSE_HEARTBEAT_MS);
          heartbeat.unref();
          resolve({ host, port: boundPort });
        });
      });
    },
    close() {
      clearInterval(heartbeat);
      heartbeat = undefined;
      for (const client of sseClients) client.end();
      sseClients.clear();
      return new Promise((resolve) => {
        if (!server) return resolve();
        const s = server;
        server = null;
        s.close(() => resolve());
      });
    },
    broadcast(channel, payload) {
      if (sseClients.size === 0) return;
      const frame = `data: ${JSON.stringify({ channel, payload })}\n\n`;
      for (const client of sseClients) {
        if (!client.destroyed && !client.writableEnded) client.write(frame);
      }
    },
    revokeAllSessions() {
      sessions.clear();
    },
  };
}
