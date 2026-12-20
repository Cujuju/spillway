import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Handlers } from './ipcHandlers';
import { createWebServer, SESSION_COOKIE_NAME, type WebServer } from './webServer';

const tempDirs: string[] = [];
const servers: WebServer[] = [];

function makeStaticDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-web-'));
  tempDirs.push(dir);
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><body>Spillway</body></html>');
  writeFileSync(path.join(dir, 'app.js'), 'console.log("ok");');
  writeFileSync(path.join(dir, '..', 'outside-secret.txt'), 'secret-outside');
  return dir;
}

function makeHandlers(overrides: Partial<Record<keyof Handlers, (...args: unknown[]) => unknown>> = {}): Handlers {
  return new Proxy(overrides as Record<string, (...args: unknown[]) => unknown>, {
    get(target, prop: string) {
      return target[prop] ?? (() => ({ ok: true, method: prop }));
    },
  }) as unknown as Handlers;
}

async function startTestServer(options: {
  token?: string;
  handlers?: Partial<Record<keyof Handlers, (...args: unknown[]) => unknown>>;
  onQuit?: () => void;
} = {}) {
  const staticDir = makeStaticDir();
  const token = options.token ?? 'test-web-token-12345';
  const server = createWebServer({
    host: '127.0.0.1',
    port: 0,
    staticDir,
    handlers: makeHandlers(options.handlers),
    getAccessToken: () => token,
    platform: 'linux',
    hourCycle: 'h23',
    onQuit: options.onQuit,
  });
  servers.push(server);
  const { port } = await server.start();
  return { server, baseUrl: `http://127.0.0.1:${port}`, port, token, staticDir };
}

/** Raw HTTP GET without URL normalization so `..` segments reach the server verbatim. */
function rawGet(port: number, rawPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('webServer', () => {
  it('rejects unauthenticated RPC, send, and SSE requests with 401', async () => {
    const { baseUrl } = await startTestServer();
    expect((await fetch(`${baseUrl}/api/rpc/proxyStatus`, { method: 'POST' })).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/send/quit`, { method: 'POST' })).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/events`)).status).toBe(401);

    const statusRes = await fetch(`${baseUrl}/api/auth/status`);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({ authenticated: false });
  });

  it('authenticates with Bearer token and invokes RPC handlers with error propagation', async () => {
    const proxyStatus = vi.fn(() => ({ state: 'running', port: 8317 }));
    const clearProxyLogs = vi.fn(() => { throw new Error('boom from handler'); });
    const { baseUrl, token } = await startTestServer({ handlers: { proxyStatus, clearProxyLogs } });

    const bad = await fetch(`${baseUrl}/api/rpc/proxyStatus`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(bad.status).toBe(401);

    const ok = await fetch(`${baseUrl}/api/rpc/proxyStatus`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ args: [] }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ result: { state: 'running', port: 8317 } });
    expect(proxyStatus).toHaveBeenCalledOnce();

    const fail = await fetch(`${baseUrl}/api/rpc/clearProxyLogs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(fail.status).toBe(500);
    expect(await fail.json()).toEqual({ error: { message: 'boom from handler' } });

    const unknown = await fetch(`${baseUrl}/api/rpc/notARealMethod`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(unknown.status).toBe(400);
  });

  it('supports cookie login, status, authenticated RPC, and logout revocation', async () => {
    const onQuit = vi.fn();
    const { baseUrl, token } = await startTestServer({ onQuit });

    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'nope' }),
    });
    expect(badLogin.status).toBe(401);

    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ token }),
    });
    expect(login.status).toBe(200);
    const setCookie = login.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Secure');
    const cookie = setCookie.split(';')[0]!;

    const status = await fetch(`${baseUrl}/api/auth/status`, { headers: { cookie } });
    expect(await status.json()).toEqual({ authenticated: true, platform: 'linux', hourCycle: 'h23', isWeb: true });

    const sendQuit = await fetch(`${baseUrl}/api/send/quit`, { method: 'POST', headers: { cookie } });
    expect(sendQuit.status).toBe(200);
    expect(onQuit).toHaveBeenCalledOnce();

    const logout = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { cookie } });
    expect(logout.status).toBe(200);
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');

    const afterLogout = await fetch(`${baseUrl}/api/rpc/proxyStatus`, { method: 'POST', headers: { cookie } });
    expect(afterLogout.status).toBe(401);
  });

  it('delivers broadcast events over SSE', async () => {
    const { server, baseUrl, token } = await startTestServer();
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/events`, {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    server.broadcast('proxy:status-changed', { state: 'running' });
    const chunk = await reader.read();
    const text = new TextDecoder().decode(chunk.value);
    expect(text).toContain('data: {"channel":"proxy:status-changed","payload":{"state":"running"}}\n\n');
    controller.abort();
  });

  it('serves static files with nosniff and rejects path traversal', async () => {
    const { baseUrl, port } = await startTestServer();
    const indexRes = await fetch(`${baseUrl}/`);
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get('content-type')).toContain('text/html');
    expect(indexRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await indexRes.text()).toContain('Spillway');

    const jsRes = await fetch(`${baseUrl}/app.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toContain('text/javascript');

    const traversal = await rawGet(port, '/../outside-secret.txt');
    expect(traversal.status).toBe(403);
    expect(traversal.body).not.toContain('secret-outside');

    const encodedTraversal = await rawGet(port, '/%2e%2e/outside-secret.txt');
    expect(encodedTraversal.status).toBe(403);
    expect(encodedTraversal.body).not.toContain('secret-outside');
  });
});
