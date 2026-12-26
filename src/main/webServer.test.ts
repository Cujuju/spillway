import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Handlers } from './ipcHandlers';
import { pinnedFetch } from './pinnedFetch';
import { testCertificate } from './testCertificate';
import type { StoredWebLink } from './webLinks';
import { createWebServer, SESSION_COOKIE_NAME, type WebServer } from './webServer';

const tempDirs: string[] = [];
const servers: WebServer[] = [];

const HASHED_SCRIPT = 'console.log("hashed");'.repeat(200);

function makeStaticDir(): string {
  const parent = mkdtempSync(path.join(os.tmpdir(), 'spillway-web-'));
  tempDirs.push(parent);
  const dir = path.join(parent, 'static');
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><body>Spillway</body></html>');
  writeFileSync(path.join(dir, 'app.js'), 'console.log("ok");');
  mkdirSync(path.join(dir, 'assets'));
  writeFileSync(path.join(dir, 'assets', 'Root-abcd1234.js'), HASHED_SCRIPT);
  writeFileSync(path.join(parent, 'outside-secret.txt'), 'secret-outside');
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
  getAccessToken?: () => string;
  handlers?: Partial<Record<keyof Handlers, (...args: unknown[]) => unknown>>;
  onQuit?: () => void;
  redeemLoginCode?: (code: string) => boolean;
  acceptsConnection?: () => boolean;
} = {}) {
  const links: StoredWebLink[] = [];
  const staticDir = makeStaticDir();
  const token = options.token ?? 'test-web-token-12345';
  const server = createWebServer({
    host: '127.0.0.1',
    port: 0,
    staticDir,
    handlers: makeHandlers(options.handlers),
    getAccessToken: options.getAccessToken ?? (() => token),
    platform: 'linux',
    hourCycle: 'h23',
    onQuit: options.onQuit,
    links: { list: () => links, save: async (link) => { links.splice(0, links.length, ...links.filter((l) => l.id !== link.id), link); } },
    redeemLoginCode: options.redeemLoginCode,
    acceptsConnection: options.acceptsConnection,
    instance: () => ({ id: 'instance-id', name: 'Private name', linksOthers: true }),
  });
  servers.push(server);
  const { port } = await server.start();
  return { server, links, baseUrl: `http://127.0.0.1:${port}`, port, token };
}

it('answers the local network only through its encrypted listener', async () => {
  const { server, port, token } = await startTestServer({ acceptsConnection: () => false });
  const { pin, ...identity } = testCertificate();
  const url = `https://127.0.0.1:${await server.listenSecurely({ ...identity, port: 0 })}/api/auth/status`;
  const status = await (await pinnedFetch(url, { headers: { authorization: `Bearer ${token}` } }, pin)).json();
  expect(status).toMatchObject({ authenticated: true });
  await expect(fetch(`http://127.0.0.1:${port}/api/auth/status`)).rejects.toThrow();
  await server.close();
  await expect(pinnedFetch(url, undefined, pin)).rejects.toThrow();
});

async function login(baseUrl: string, token: string, headers?: Record<string, string>): Promise<Response> {
  return fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ token }),
  });
}

function sessionCookie(loginResponse: Response): string {
  return loginResponse.headers.get('set-cookie')!.split(';')[0]!;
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
  it.each(['rpc/proxyStatus', 'auth/link'])('rejects revoked access while reading the body for %s', async (route) => {
    let checked!: () => void;
    const authorized = new Promise<void>((resolve) => { checked = resolve; });
    let token = 'before';
    const proxyStatus = vi.fn();
    const { port, links } = await startTestServer({ handlers: { proxyStatus }, getAccessToken: () => { checked(); return token; } });
    const status = new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: `/api/${route}`, method: 'POST',
        headers: { authorization: 'Bearer before', 'content-type': 'application/json' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.write('{');
      void authorized.then(() => {
        token = 'after';
        req.end(`"id":"desk","name":"Desk","token":"${'a'.repeat(43)}"}`);
      });
    });
    expect(await status).toBe(401);
    expect(proxyStatus).not.toHaveBeenCalled();
    expect(links).toEqual([]);
  });

  it('rejects unauthenticated RPC, send, and SSE requests with 401', async () => {
    const { baseUrl } = await startTestServer();
    expect((await fetch(`${baseUrl}/api/rpc/proxyStatus`, { method: 'POST' })).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/send/quit`, { method: 'POST' })).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/events`)).status).toBe(401);

    const statusRes = await fetch(`${baseUrl}/api/auth/status`);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({ authenticated: false, instance: { id: 'instance-id' } });
  });

  it('links a Spillway for a one-time code, once, and never without one', async () => {
    const codes = new Set(['good']);
    const { baseUrl, links } = await startTestServer({ redeemLoginCode: (code) => codes.delete(code) });
    const credential = 'a'.repeat(43);
    const link = (extra: object) => fetch(`${baseUrl}/api/auth/link`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'desk', name: 'Desk', token: credential, ...extra }),
    }).then((res) => res.status);
    expect(await link({})).toBe(401);
    expect(await link({ code: 'wrong' })).toBe(401);
    expect(await link({ code: '' })).toBe(401);
    expect(links).toEqual([]);
    expect(await link({ code: 'good' })).toBe(200);
    expect(await link({ code: 'good' })).toBe(401);
    const status = await fetch(`${baseUrl}/api/auth/status`, { headers: { authorization: `Bearer ${credential}` } });
    expect(await status.json()).toMatchObject({ authenticated: true, instance: { name: 'Private name', linksOthers: true } });
  });

  it('drops a connection it does not accept without answering', async () => {
    const { baseUrl } = await startTestServer({ acceptsConnection: () => false });
    await expect(fetch(`${baseUrl}/api/auth/status`)).rejects.toThrow('fetch failed');
  });

  it('cuts a request still being answered when told to close at once', async () => {
    const { baseUrl, server, token } = await startTestServer({ handlers: { proxyStatus: () => new Promise(() => undefined) } });
    const pending = fetch(`${baseUrl}/api/rpc/proxyStatus`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{"args":[]}',
    });
    const cut = expect(pending).rejects.toThrow('fetch failed');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await server.close(true);
    await cut;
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
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    });
    expect(unknown.status).toBe(400);
  });

  it('supports cookie login, status, authenticated RPC, and logout revocation', async () => {
    const onQuit = vi.fn();
    const { baseUrl, token } = await startTestServer({ onQuit });

    const badLogin = await login(baseUrl, 'nope');
    expect(badLogin.status).toBe(401);

    const loginResponse = await login(baseUrl, token, { 'x-forwarded-proto': 'https' });
    expect(loginResponse.status).toBe(200);
    const setCookie = loginResponse.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Secure');
    const cookie = sessionCookie(loginResponse);
    const httpsOrigin = baseUrl.replace('http:', 'https:');

    const status = await fetch(`${baseUrl}/api/auth/status`, { headers: { cookie } });
    expect(await status.json()).toEqual({ authenticated: true, platform: 'linux', hourCycle: 'h23', isWeb: true, instance: { id: 'instance-id', name: 'Private name', linksOthers: true } });

    const rpc = await fetch(`${baseUrl}/api/rpc/proxyStatus`, {
      method: 'POST',
      headers: { cookie, origin: httpsOrigin, 'x-forwarded-proto': 'https', 'content-type': 'application/json; charset=utf-8' },
    });
    expect(rpc.status).toBe(200);

    const sendQuit = await fetch(`${baseUrl}/api/send/quit`, {
      method: 'POST', headers: { cookie, origin: baseUrl, 'content-type': 'application/json' },
    });
    expect(sendQuit.status).toBe(200);
    expect(onQuit).toHaveBeenCalledOnce();

    const logout = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { cookie, origin: baseUrl } });
    expect(logout.status).toBe(200);
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');

    const afterLogout = await fetch(`${baseUrl}/api/rpc/proxyStatus`, { method: 'POST', headers: { cookie } });
    expect(afterLogout.status).toBe(401);
  });

  it('rejects cookie POSTs with missing or mismatched origins before running handlers', async () => {
    const proxyStatus = vi.fn();
    const onQuit = vi.fn();
    const { baseUrl, token } = await startTestServer({ handlers: { proxyStatus }, onQuit });
    const cookie = sessionCookie(await login(baseUrl, token));

    for (const route of ['rpc/proxyStatus', 'send/quit', 'auth/logout']) {
      const headers = { cookie, 'content-type': 'application/json' };
      const withoutOrigin = await fetch(`${baseUrl}/api/${route}`, { method: 'POST', headers });
      expect(withoutOrigin.status).toBe(403);
      const crossOrigin = await fetch(`${baseUrl}/api/${route}`, {
        method: 'POST', headers: { ...headers, origin: 'https://other.example' },
      });
      expect(crossOrigin.status).toBe(403);
    }

    expect(proxyStatus).not.toHaveBeenCalled();
    expect(onQuit).not.toHaveBeenCalled();
    const status = await fetch(`${baseUrl}/api/auth/status`, { headers: { cookie } });
    expect(await status.json()).toMatchObject({ authenticated: true });
  });

  it('requires JSON content types for RPC and send regardless of authentication type', async () => {
    const { baseUrl, token } = await startTestServer();
    const cookie = sessionCookie(await login(baseUrl, token));
    const authHeaders: Record<string, string>[] = [{ cookie, origin: baseUrl }, { authorization: `Bearer ${token}` }];
    for (const auth of authHeaders) {
      for (const route of ['rpc/proxyStatus', 'send/quit']) {
        const missing = await fetch(`${baseUrl}/api/${route}`, { method: 'POST', headers: auth });
        expect(missing.status).toBe(415);
        const plainText = await fetch(`${baseUrl}/api/${route}`, {
          method: 'POST', headers: { ...auth, 'content-type': 'text/plain' }, body: '{"args":[]}',
        });
        expect(plainText.status).toBe(415);
      }
    }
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

  it('closes every SSE stream owned by the logged-out session', async () => {
    const { server, baseUrl, token } = await startTestServer();
    const cookie = sessionCookie(await login(baseUrl, token));
    const otherCookie = sessionCookie(await login(baseUrl, token));
    const stream = async (cookie: string) => {
      const response = await fetch(`${baseUrl}/api/events`, { headers: { cookie } });
      expect(response.status).toBe(200);
      return response.body!.getReader();
    };
    const [first, second, other] = await Promise.all([stream(cookie), stream(cookie), stream(otherCookie)]);
    const reads = [first.read(), second.read()];

    const logout = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { cookie, origin: baseUrl } });
    expect(logout.status).toBe(200);
    expect((await Promise.all(reads)).map(({ done }) => done)).toEqual([true, true]);

    server.broadcast('proxy:status-changed', { state: 'running' });
    const chunk = await other.read();
    expect(new TextDecoder().decode(chunk.value)).toContain('proxy:status-changed');
    await other.cancel();
  });

  it('exchanges a sign-in code for a session', async () => {
    const codes = new Set(['one-time']);
    const { baseUrl } = await startTestServer({ redeemLoginCode: (code) => codes.delete(code) });
    const withCode = (code: string) => fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }),
    });
    const first = await withCode('one-time');
    expect(first.status).toBe(200);
    const status = await fetch(`${baseUrl}/api/auth/status`, { headers: { cookie: sessionCookie(first) } });
    expect(await status.json()).toMatchObject({ authenticated: true });
    expect((await withCode('one-time')).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/auth/login`, { method: 'POST', body: '{}' })).status).toBe(401);
  });

  it('keeps linked credentials separate, replaceable only by their owner', async () => {
    const { server, baseUrl, token, links } = await startTestServer();
    const credential = (letter: string) => letter.repeat(43);
    const link = (bearer: string, body: unknown) => fetch(`${baseUrl}/api/auth/link`, {
      method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const status = async (bearer: string) => (await (await fetch(`${baseUrl}/api/auth/status`, { headers: { authorization: `Bearer ${bearer}` } })).json() as { authenticated: boolean }).authenticated;

    expect((await link('wrong', { id: 'a', name: 'A', token: credential('a') })).status).toBe(401);
    const cookie = sessionCookie(await login(baseUrl, token));
    expect((await fetch(`${baseUrl}/api/auth/link`, { method: 'POST', headers: { cookie, origin: baseUrl }, body: '{}' })).status).toBe(401);
    expect((await link(token, { id: 'a', name: 'A', token: 'short' })).status).toBe(400);
    expect((await link(token, { id: 'a', name: 'A', token: credential('a') })).status).toBe(200);
    expect((await link(token, { id: 'b', name: 'B', token: credential('b') })).status).toBe(200);
    expect((await link(credential('a'), { id: 'b', name: 'B', token: credential('c') })).status).toBe(403);
    expect((await link(credential('a'), { id: 'a', name: 'A', token: credential('d') })).status).toBe(200);
    expect([await status(credential('a')), await status(credential('b')), await status(credential('d'))]).toEqual([false, true, true]);

    const open = async (headers: Record<string, string>) => (await fetch(`${baseUrl}/api/events`, { headers })).body!.getReader();
    const [browser, direct, a, b] = [await open({ cookie }), await open({ authorization: `Bearer ${token}` }),
      await open({ authorization: `Bearer ${credential('d')}` }), await open({ authorization: `Bearer ${credential('b')}` })];
    server.revokeTokenAccess();
    expect([(await browser.read()).done, (await direct.read()).done]).toEqual([true, true]);
    links.splice(links.findIndex((l) => l.id === 'a'), 1);
    server.disconnectLink('a');
    expect((await a.read()).done).toBe(true);
    expect(await status(credential('d'))).toBe(false);
    server.broadcast('proxy:status-changed', { state: 'running' });
    expect((await b.read()).done).toBe(false);
    await b.cancel();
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

  it('lets browsers keep hashed files only, never the page answering for a missing one', async () => {
    const { baseUrl } = await startTestServer();
    const caching = async (file: string) => (await fetch(`${baseUrl}${file}`)).headers.get('cache-control');
    expect(await caching('/assets/Root-abcd1234.js')).toBe('public, max-age=31536000, immutable');
    expect(await caching('/assets/Root-gone0000.js')).toBe('no-cache');
    expect(await caching('/assets/')).toBe('no-cache');
    expect(await caching('/')).toBe('no-cache');
    expect(await caching('/app.js')).toBe('no-cache');
  });

  it('compresses large replies and scripts only for clients that accept it', async () => {
    const rows = Array.from({ length: 500 }, (_, id) => ({ id, name: 'é' }));
    const { server, port, token } = await startTestServer({ handlers: {
      usageHistory: () => rows, usageLatest: () => 'small', proxyKeys: () => rows, traceQuery: () => { throw new Error('x'.repeat(5_000)); },
    } });
    const raw = (method: string, url: string, encoding?: string) => new Promise<{ headers: IncomingHttpHeaders; body: Buffer; status?: number }>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: url, method, headers: {
        authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(encoding === undefined ? {} : { 'accept-encoding': encoding }),
      } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks), status: res.statusCode }));
      });
      req.on('error', reject);
      req.end();
    });
    const plain = JSON.stringify({ result: rows });

    const packed = await raw('POST', '/api/rpc/usageHistory', 'gzip, br');
    expect(packed.headers).toMatchObject({ 'content-encoding': 'gzip', 'content-length': String(packed.body.length), vary: 'Accept-Encoding' });
    expect(packed.body.length).toBeLessThan(plain.length / 2);
    expect(gunzipSync(packed.body).toString()).toBe(plain);
    for (const encoding of [undefined, 'br', 'gzip;q=0']) {
      const old = await raw('POST', '/api/rpc/usageHistory', encoding);
      expect([old.headers['content-encoding'], old.body.toString()]).toEqual([undefined, plain]);
    }
    const failed = await raw('POST', '/api/rpc/traceQuery', 'gzip');
    expect([failed.status, JSON.parse(gunzipSync(failed.body).toString()).error.message.length]).toEqual([500, 5_000]);
    for (const method of ['usageLatest', 'proxyKeys']) expect((await raw('POST', `/api/rpc/${method}`, 'gzip')).headers['content-encoding']).toBeUndefined();

    const script = await raw('GET', '/assets/Root-abcd1234.js', 'gzip');
    expect([script.headers['content-encoding'], gunzipSync(script.body).toString()]).toEqual(['gzip', HASHED_SCRIPT]);
    expect((await raw('HEAD', '/assets/Root-abcd1234.js', 'gzip')).headers['content-encoding']).toBe('gzip');
    expect((await raw('GET', '/assets/Root-abcd1234.js')).body.toString()).toBe(HASHED_SCRIPT);

    // A linked Spillway on the local network asks for it too, and reads it decoded.
    const { pin, ...identity } = testCertificate();
    const secure = `https://127.0.0.1:${await server.listenSecurely({ ...identity, port: 0 })}/api/rpc/usageHistory`;
    const init = { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } };
    const linked = await pinnedFetch(secure, init, pin);
    expect([linked.headers.get('vary'), linked.headers.get('content-encoding')]).toEqual(['Accept-Encoding', null]);
    expect(await linked.json()).toEqual({ result: rows });
  });
});
