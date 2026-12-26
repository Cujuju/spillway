import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import type { Socket } from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { TLSSocket } from 'node:tls';
import { constants, createGzip, gzip } from 'node:zlib';
import { INVOKE, PAGE_HEADER, PAGE_PARAMETER, PAGE_RELOAD, SEND } from '@shared/ipcChannels';
import type { HourCycle } from '@shared/timeFormat';
import { WEB_LINK_PATH, WEB_PAIR_PATH, type WebInstance } from '@shared/webAccess';
import type { Handlers } from './ipcHandlers';
import { acceptsGzip } from './mobileServer';
import { linkForToken, parseLinkRequest, storedLink, type WebLinkStore } from './webLinks';
import type { LoginCodeUse } from './webLoginCodes';
import type { PairingHost } from './webPairing';

export const DEFAULT_WEB_HOST = '127.0.0.1';
export const EVERY_INTERFACE = '0.0.0.0';
/** Adjacent to the mobile server's 47330 so both Spillway listeners stay grouped. */
export const DEFAULT_WEB_PORT = 47331;
const MAX_PORT = 65_535;
/** The port in `raw` (a flag or SPILLWAY_WEB_PORT), or the default when it is empty. */
export function webPort(raw: string | null | undefined): number {
  if (!raw?.trim()) return DEFAULT_WEB_PORT;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_PORT) throw new Error(`Invalid web port: ${raw}`);
  return parsed;
}
export const SSE_HEARTBEAT_MS = 25_000;
export const SESSION_COOKIE_NAME = 'spillway_session';
export const MAX_RPC_BODY_BYTES = 10 * 1024 * 1024;
const SESSION_TOKEN_BYTES = 32;
/** Replies worth compressing. Others can hold credentials, whose compressed size would hint at their content. */
const COMPRESSED_METHODS = /^(?:activity|archive|canary|conversationNames|drift|eval|priceCatalog|proxyLogs|thinking|trace|usage)/;
/** Below about one network packet, compressing saves nothing. */
const MIN_GZIP_BYTES = 1_024;
const SPENT_CODE_ERROR = 'This sign-in link expired or was already used';
const SWITCHED_ERROR = 'This browser switched to another Spillway; the page is reloading';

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
const TEXT_MIME = /^(?:text\/|application\/json|image\/svg)/;

/** The open pages of one browser session, as its view reaches them. */
export interface WebViewClient {
  emit(channel: string, payload: unknown): void;
  reload(): void;
}

/** What one browser session sees when this Spillway can show others: its own instance, or a linked one. */
export interface WebView {
  /** The generation a page loading now is bound to; calls from any other page are refused. */
  page(): string;
  shown(): string | null;
  /** Undefined: this Spillway's handlers answer. */
  route(method: keyof typeof INVOKE, args: unknown[], page: string): Promise<unknown> | undefined;
  passesLocalEvent(channel: string): boolean;
  /** Whether any of its pages is open. */
  watch(on: boolean): void;
  dispose(): void;
}

export interface WebServerOptions {
  host?: string;
  port?: number;
  staticDir: string;
  handlers: Handlers;
  /** Answers linked Spillways in place of `handlers`. */
  linkHandlers?: Handlers;
  /** Gives each browser session its own view; without it every one sees this Spillway only. */
  openView?: (client: WebViewClient) => WebView;
  getAccessToken: () => string;
  /** Linked Spillways' own credentials; without it only the access token works. */
  links?: WebLinkStore;
  /** Spends a one-time sign-in code; false when unknown, used or expired. */
  redeemLoginCode?: (code: string, use: LoginCodeUse) => boolean;
  /** Shows a code to a Spillway on the local network that asks to link. */
  pairing?: PairingHost & { accepts(socket: Socket): boolean };
  /** Identifies this Spillway to the ones linking to it. */
  instance?: () => WebInstance;
  /** Drops connections it rejects before reading them; without it all are served. */
  acceptsConnection?: (socket: Socket) => boolean;
  platform?: string;
  hourCycle?: HourCycle;
  onQuit?: () => void;
}

export interface WebServer {
  start(): Promise<{ host: string; port: number }>;
  /** Also serves over TLS on every interface; returns the port. `acceptsConnection` applies only to the plain listener. */
  listenSecurely(options: { cert: string; key: string; port: number }): Promise<number>;
  /** Stops listening. Requests being answered finish first, unless `cut` drops them. */
  close(cut?: boolean): Promise<void>;
  broadcast(channel: string, payload: unknown): void;
  /** Ends every session and stream opened with the access token. Linked Spillways stay connected. */
  revokeTokenAccess(): void;
  disconnectLink(id: string): void;
}

/** Whose credential opened a request; both null for the access token itself. */
interface Caller { session: string | null; link: string | null }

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

function hasSameOrigin(req: IncomingMessage): boolean {
  const { host, origin } = req.headers;
  if (!host || !origin) return false;
  const protocol = isSecureRequest(req) ? 'https' : 'http';
  return origin === URL.parse(`${protocol}://${host}`)?.origin;
}

function cookieHeader(value: string, secure: boolean, maxAge?: number): string {
  const parts = [`${SESSION_COOKIE_NAME}=${value}`, 'HttpOnly', 'SameSite=Strict', 'Path=/'];
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>, compress = false): void {
  const payload = Buffer.from(JSON.stringify(body));
  const send = (sent: Buffer, encoding?: Record<string, string>) => {
    if (res.destroyed) return;
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': sent.length,
      'cache-control': 'no-store',
      vary: 'Accept-Encoding',
      'x-content-type-options': 'nosniff',
      ...encoding,
      ...extraHeaders,
    });
    res.end(sent);
  };
  if (!compress || payload.length < MIN_GZIP_BYTES || !acceptsGzip(res.req.headers['accept-encoding'])) return send(payload);
  gzip(payload, { level: constants.Z_BEST_SPEED }, (error, compressed) => (error ? send(payload) : send(compressed, { 'content-encoding': 'gzip' })));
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
  const sessions = new Map<string, WebView | null>();
  const sseClients = new Map<ServerResponse, Caller>();
  let servers: Server[] = [];
  let heartbeat: ReturnType<typeof setInterval> | undefined;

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

    const file = isRegularFile(candidate) ? candidate : path.join(rootDir, 'index.html');
    if (!isRegularFile(file)) return sendJson(res, 404, { error: { message: 'Not found' } });

    const mime = MIME_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    const compress = TEXT_MIME.test(mime) && acceptsGzip(req.headers['accept-encoding']);
    res.writeHead(200, {
      'content-type': mime,
      // Vite puts a content hash in these names; index.html answering for a missing one must not be kept.
      'cache-control': file.startsWith(path.join(rootDir, 'assets') + path.sep) ? 'public, max-age=31536000, immutable' : 'no-cache',
      vary: 'Accept-Encoding',
      'x-content-type-options': 'nosniff',
      ...(compress ? { 'content-encoding': 'gzip' } : {}),
    });
    if (req.method === 'HEAD') { res.end(); return; }
    // A failed read cuts the connection, so a truncated file is never kept as complete.
    pipeline([createReadStream(file), ...(compress ? [createGzip()] : []), res], () => undefined);
  }

  async function handleLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: unknown;
    try { body = await readJsonBody(req); } catch (err) {
      return sendJson(res, err instanceof PayloadTooLargeError ? 413 : 400, { error: { message: (err as Error).message } });
    }
    const { token, code } = (body ?? {}) as { token?: unknown; code?: unknown };
    if (typeof code === 'string') {
      if (!options.redeemLoginCode?.(code, 'sign-in')) return sendJson(res, 401, { error: { message: SPENT_CODE_ERROR } });
    } else if (typeof token !== 'string' || !tokensEqual(token, options.getAccessToken())) {
      return sendJson(res, 401, { error: { message: 'Invalid access token' } });
    }
    const session = randomBytes(SESSION_TOKEN_BYTES).toString('base64url');
    sessions.set(session, options.openView?.({
      emit: (channel, payload) => sendWhere((caller) => caller.session === session, channel, payload),
      reload: () => sendWhere((caller) => caller.session === session, PAGE_RELOAD, null),
    }) ?? null);
    sendJson(res, 200, { authenticated: true }, { 'set-cookie': cookieHeader(session, isSecureRequest(req)) });
  }

  function sendWhere(matches: (caller: Caller) => boolean, channel: string, payload: unknown): void {
    let frame: string | undefined;
    for (const [client, caller] of sseClients) {
      if (client.destroyed || client.writableEnded || !matches(caller)) continue;
      client.write(frame ??= `data: ${JSON.stringify({ channel, payload })}\n\n`);
    }
  }

  const viewOf = ({ session }: Caller) => (session === null ? null : sessions.get(session) ?? null);

  function removeClient(client: ServerResponse): void {
    const caller = sseClients.get(client);
    if (!caller) return;
    sseClients.delete(client);
    if (![...sseClients.values()].some(({ session }) => session === caller.session)) viewOf(caller)?.watch(false);
  }

  function disconnectClient(client: ServerResponse): void {
    removeClient(client);
    client.end();
  }

  function endSessions(ended: Iterable<string>): void {
    for (const session of [...ended]) {
      sessions.get(session)?.dispose();
      sessions.delete(session);
    }
  }

  function disconnectWhere(matches: (caller: Caller) => boolean): void {
    for (const [client, caller] of sseClients) if (matches(caller)) disconnectClient(client);
  }

  function authenticate(req: IncomingMessage) {
    const cookie = parseSessionCookie(req.headers.cookie);
    const sessionId = cookie && sessions.has(cookie) ? cookie : null;
    const bearer = parseBearerToken(req.headers.authorization);
    const link = bearer === null ? null : linkForToken(options.links?.list() ?? [], bearer);
    const bearerAuthenticated = bearer !== null && (link !== null || tokensEqual(bearer, options.getAccessToken()));
    const caller: Caller | null = bearerAuthenticated || sessionId !== null ? { session: bearerAuthenticated ? null : sessionId, link } : null;
    return { caller, bearerAuthenticated, sessionId };
  }

  /** Gives a Spillway its own credential, for the access token or a one-time code. A linked one may only replace its own. */
  async function handleLink(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!options.links) return sendJson(res, 404, { error: { message: 'Not found' } });
    let body: unknown;
    try { body = await readJsonBody(req); } catch (err) {
      return sendJson(res, err instanceof PayloadTooLargeError ? 413 : 400, { error: { message: (err as Error).message } });
    }
    const { caller, bearerAuthenticated } = authenticate(req);
    const request = parseLinkRequest(body);
    if (request?.code !== undefined) {
      if (!options.redeemLoginCode?.(request.code, 'link')) return sendJson(res, 401, { error: { message: SPENT_CODE_ERROR } });
    } else {
      if (!caller || !bearerAuthenticated) return sendJson(res, 401, { error: { message: 'Unauthorized' } });
      if (!request) return sendJson(res, 400, { error: { message: 'Invalid link request' } });
      if (caller.link !== null && caller.link !== request.id) return sendJson(res, 403, { error: { message: 'Forbidden' } });
    }
    await options.links.save(storedLink(request, options.links.list()));
    sendJson(res, 200, { linked: true });
  }

  function handleLogout(req: IncomingMessage, res: ServerResponse, sessionId: string | null): void {
    if (sessionId) {
      endSessions([sessionId]);
      disconnectWhere((caller) => caller.session === sessionId);
    }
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
    const { caller, bearerAuthenticated } = authenticate(req);
    if (!caller || (!bearerAuthenticated && !hasSameOrigin(req))) return sendJson(res, 401, { error: { message: 'Unauthorized' } });
    const args = (body as { args?: unknown })?.args;
    if (args !== undefined && !Array.isArray(args)) {
      return sendJson(res, 400, { error: { message: 'RPC args must be an array' } });
    }
    const name = method as keyof typeof INVOKE;
    const compress = COMPRESSED_METHODS.test(name);
    const view = viewOf(caller);
    const page = String(req.headers[PAGE_HEADER] ?? '');
    if (view && page !== view.page()) return sendJson(res, 409, { error: { message: SWITCHED_ERROR } });
    const handlers = caller.link === null ? options.handlers : options.linkHandlers ?? options.handlers;
    try {
      const result = await (view?.route(name, args ?? [], page) ?? (handlers[name] as (...a: unknown[]) => unknown)(...(args ?? [])));
      sendJson(res, 200, { result }, undefined, compress);
    } catch (err) {
      sendJson(res, 500, { error: { message: err instanceof Error ? err.message : String(err) } }, undefined, compress);
    }
  }

  function handleSend(req: IncomingMessage, res: ServerResponse, caller: Caller, method: string): void {
    if (!Object.hasOwn(SEND, method)) {
      return sendJson(res, 400, { error: { message: `Unknown send method: ${method}` } });
    }
    // Quitting ends this Spillway, so only a page showing it may ask.
    const view = viewOf(caller);
    if (view && (req.headers[PAGE_HEADER] !== view.page() || view.shown() !== null)) return sendJson(res, 409, { error: { message: SWITCHED_ERROR } });
    if (method === 'quit') options.onQuit?.();
    sendJson(res, 200, { ok: true });
  }

  function handleEvents(res: ServerResponse, caller: Caller, page: string | null): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders();
    sseClients.set(res, caller);
    res.once('close', () => removeClient(res));
    const view = viewOf(caller);
    view?.watch(true);
    // It missed the switch while it was disconnected.
    if (view && page !== view.page()) sendWhere((other) => other === caller, PAGE_RELOAD, null);
  }

  async function onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawPath = (req.url ?? '/').split(/[?#]/, 1)[0] ?? '/';
    const method = req.method ?? 'GET';

    if (rawPath === '/api/auth/login' && method === 'POST') return handleLogin(req, res);
    const { caller, bearerAuthenticated, sessionId } = authenticate(req);
    if (rawPath === '/api/auth/status' && method === 'GET') {
      // The id alone is public: a Spillway about to link checks it for a link it already has.
      const instance = options.instance?.();
      const view = caller && viewOf(caller);
      return caller
        ? sendJson(res, 200, { authenticated: true, platform, hourCycle, isWeb: true, instance, ...(view ? { view: { page: view.page(), shown: view.shown() } } : {}) })
        : sendJson(res, 200, { authenticated: false, instance: instance && { id: instance.id } });
    }

    if (rawPath === WEB_LINK_PATH && method === 'POST') {
      return handleLink(req, res);
    }

    // The exchange is bound to the certificate, which only the local network listener has.
    if (rawPath.startsWith(WEB_PAIR_PATH) && method === 'POST' && options.pairing?.accepts(req.socket) && req.socket instanceof TLSSocket) {
      let body: unknown;
      try { body = await readJsonBody(req); } catch (err) {
        return sendJson(res, err instanceof PayloadTooLargeError ? 413 : 400, { error: { message: (err as Error).message } });
      }
      const reply = await options.pairing.answer(rawPath.slice(WEB_PAIR_PATH.length), body);
      return sendJson(res, reply.status, reply.body);
    }

    const rpc = rawPath.startsWith('/api/rpc/');
    const send = rawPath.startsWith('/api/send/');
    const logout = rawPath === '/api/auth/logout';
    if (method === 'POST' && (rpc || send || logout)) {
      if (!caller) return sendJson(res, 401, { error: { message: 'Unauthorized' } });
      if (!bearerAuthenticated && !hasSameOrigin(req)) {
        return sendJson(res, 403, { error: { message: 'Invalid request origin' } });
      }
      if (logout) return handleLogout(req, res, sessionId);
      const contentType = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
      if (contentType !== 'application/json') {
        return sendJson(res, 415, { error: { message: 'Content-Type must be application/json' } });
      }
      if (rpc) return handleRpc(req, res, rawPath.slice('/api/rpc/'.length));
      return handleSend(req, res, caller, rawPath.slice('/api/send/'.length));
    }
    if (rawPath === '/api/events' && method === 'GET') {
      if (!caller) return sendJson(res, 401, { error: { message: 'Unauthorized' } });
      return handleEvents(res, caller, new URLSearchParams(req.url?.split('?')[1]).get(PAGE_PARAMETER));
    }
    if (rawPath.startsWith('/api/')) return sendJson(res, 404, { error: { message: 'Not found' } });

    if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: { message: 'Method not allowed' } });
    serveStatic(req, res, rawPath);
  }

  function answer(req: IncomingMessage, res: ServerResponse): void {
    void onRequest(req, res).catch((err) => {
      if (!res.headersSent) sendJson(res, 500, { error: { message: err instanceof Error ? err.message : String(err) } });
      else res.end();
    });
  }

  /** Returns the port, which the system picks when `on` is 0. */
  function listen(server: Server, on: number, address: string): Promise<number> {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(on, address, () => {
        server.off('error', reject);
        servers.push(server);
        const bound = server.address();
        resolve(typeof bound === 'object' && bound ? bound.port : on);
      });
    });
  }

  return {
    async start() {
      const server = createServer(answer);
      const { acceptsConnection } = options;
      if (acceptsConnection) server.on('connection', (socket) => { if (!acceptsConnection(socket)) socket.destroy(); });
      const boundPort = await listen(server, port, host);
      heartbeat = setInterval(() => {
        for (const client of sseClients.keys()) {
          if (!client.destroyed && !client.writableEnded) client.write(': heartbeat\n\n');
        }
      }, SSE_HEARTBEAT_MS);
      heartbeat.unref();
      return { host, port: boundPort };
    },
    listenSecurely: ({ cert, key, port: securePort }) =>
      listen(createSecureServer({ cert, key, minVersion: 'TLSv1.3' }, answer), securePort, EVERY_INTERFACE),
    async close(cut = false) {
      clearInterval(heartbeat);
      heartbeat = undefined;
      for (const client of sseClients.keys()) disconnectClient(client);
      endSessions(sessions.keys());
      const closing = servers;
      servers = [];
      await Promise.all(closing.map((server) => new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (cut) server.closeAllConnections();
      })));
    },
    broadcast(channel, payload) {
      sendWhere((caller) => viewOf(caller)?.passesLocalEvent(channel) ?? true, channel, payload);
    },
    revokeTokenAccess() {
      endSessions(sessions.keys());
      disconnectWhere((caller) => caller.link === null);
    },
    disconnectLink(id) {
      disconnectWhere((caller) => caller.link === id);
    },
  };
}
