import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { get, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_DISMISSED_EARLY_RESETS } from '@shared/earlyResets';
import { MOBILE_DISMISS_EARLY_RESETS_PATH, MOBILE_LINK_PATH, MOBILE_PATH, MOBILE_RESET_CREDIT_PATH, MOBILE_UI_HAVE_PARAM, MOBILE_UI_PATH, type MobileDesktopInfo, type MobileSnapshot, type MobileUIReply } from '@shared/mobileCompanion';
import { startMobileServer } from './mobileServer';

const versionPattern = /^[0-9a-f]{64}$/;
const access = { authorize: (header: string) => header === 'Bearer ok' ? null : false, confirm: async () => true };
const overview = async () => ({} as never);
const headers = { authorization: 'Bearer ok' };
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('startMobileServer UI serving', () => {
  const staticBundle = { javascript: 'cached', stylesheet: 'cached-css' };

  it('reads mobile UI fresh from disk per request when given a loader (unpackaged dev mode)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'spillway-mobile-ui-'));
    dirs.push(dir);
    const jsPath = path.join(dir, 'app.js');
    const cssPath = path.join(dir, 'app.css');
    writeFileSync(jsPath, 'console.log("v1");');
    writeFileSync(cssPath, 'body { color: red; }');

    const { readFileSync } = await import('node:fs');
    const srv = await startMobileServer(0, access, overview, () => ({
      javascript: readFileSync(jsPath, 'utf8'),
      stylesheet: readFileSync(cssPath, 'utf8'),
    }));
    try {
      const first = await fetch(`${srv.url}${MOBILE_UI_PATH}`, { headers });
      expect(first.status).toBe(200);
      const firstBundle = await first.json() as MobileUIReply;
      expect(firstBundle).toEqual({
        version: expect.stringMatching(versionPattern), javascript: 'console.log("v1");', stylesheet: 'body { color: red; }',
      });

      // Rebuild mobile UI on disk while server stays running: next request sees v2 immediately.
      writeFileSync(jsPath, 'console.log("v2");');
      writeFileSync(cssPath, 'body { color: blue; }');

      const second = await fetch(`${srv.url}${MOBILE_UI_PATH}?${MOBILE_UI_HAVE_PARAM}=${firstBundle.version}`, { headers });
      expect(second.status).toBe(200);
      const secondBundle = await second.json() as MobileUIReply;
      expect(secondBundle).toEqual({
        version: expect.stringMatching(versionPattern), javascript: 'console.log("v2");', stylesheet: 'body { color: blue; }',
      });
      expect(secondBundle.version).not.toBe(firstBundle.version);
    } finally {
      await srv.close();
    }
  });

  it('returns only the version when a packaged bundle matches have', async () => {
    const srv = await startMobileServer(0, access, overview, staticBundle);
    try {
      const url = `${srv.url}${MOBILE_UI_PATH}`;
      const res = await fetch(url, { headers });
      expect(res.status).toBe(200);
      const bundle = await res.json() as MobileUIReply;
      expect(bundle).toEqual({ version: expect.stringMatching(versionPattern), ...staticBundle });

      const matched = await fetch(`${url}?${MOBILE_UI_HAVE_PARAM}=${bundle.version}`, { headers });
      expect(matched.status).toBe(200);
      expect(await matched.json()).toEqual({ version: bundle.version });
    } finally {
      await srv.close();
    }
  });

  it.each([
    { acceptEncoding: 'br, GZIP; Q=0.5', contentEncoding: 'gzip' },
    { acceptEncoding: 'br, gzip; q=0.000', contentEncoding: undefined },
    { acceptEncoding: undefined, contentEncoding: undefined },
  ])('sends $contentEncoding content encoding for Accept-Encoding $acceptEncoding', async ({ acceptEncoding, contentEncoding }) => {
    const srv = await startMobileServer(0, access, overview, staticBundle);
    try {
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        get(`${srv.url}${MOBILE_UI_PATH}`, {
          headers: acceptEncoding ? { ...headers, 'Accept-Encoding': acceptEncoding } : headers,
        }, resolve).on('error', reject);
      });
      const chunks: Buffer[] = [];
      for await (const chunk of res) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-encoding']).toBe(contentEncoding);
      expect(res.headers.vary).toBe('Accept-Encoding');
      expect(JSON.parse((contentEncoding ? gunzipSync(body) : body).toString('utf8'))).toEqual({
        version: expect.stringMatching(versionPattern), ...staticBundle,
      });
    } finally {
      await srv.close();
    }
  });
});

describe('startMobileServer reset credits', () => {
  const spendReset = vi.fn(async () => 'reset' as const);
  let server: Awaited<ReturnType<typeof startMobileServer>>;
  let desktopId: MobileSnapshot['desktopId'];
  beforeEach(async () => {
    spendReset.mockClear();
    server = await startMobileServer(0, access, overview, undefined, undefined, spendReset);
    const response = await fetch(`${server.url}${MOBILE_PATH}`, { headers });
    expect(response.status).toBe(200);
    ({ desktopId } = await response.json() as MobileSnapshot);
    expect(desktopId).toEqual(expect.stringMatching(/\S/));
  });
  afterEach(() => server.close());

  const post = (body: string, authorization = headers.authorization) =>
    fetch(`${server.url}${MOBILE_RESET_CREDIT_PATH}`, {
      method: 'POST', headers: { authorization, 'Content-Type': 'application/json' }, body,
    });

  it('returns the reset outcome for the desktop shown in the overview', async () => {
    const request = { desktopId, accountId: 'account', grantId: 'fable-grant' };
    const response = await post(JSON.stringify(request));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: 'reset' });
    expect(spendReset).toHaveBeenCalledExactlyOnceWith(request);
  });

  it('rejects a reset for another desktop', async () => {
    const response = await post(JSON.stringify({ desktopId: 'another-desktop', accountId: 'account' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ error: 'This screen shows another desktop. Refresh and try again.' });
    expect(spendReset).not.toHaveBeenCalled();
  });

  it('returns a spend error in a successful HTTP reply', async () => {
    spendReset.mockRejectedValueOnce(new Error('Account not found'));
    const request = { desktopId, accountId: 'unknown' };
    const response = await post(JSON.stringify(request));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ error: 'Account not found' });
    expect(spendReset).toHaveBeenCalledExactlyOnceWith(request);
  });

  it.each([
    '{', 'null', '[]', '{}', '{"accountId":"account"}', '{"desktopId":"","accountId":"account"}',
    '{"desktopId":"desktop","accountId":""}', '{"desktopId":"desktop","accountId":"account","grantId":null}',
  ])(
    'rejects invalid reset body %s', async (body) => {
      expect((await post(body)).status).toBe(400);
      expect(spendReset).not.toHaveBeenCalled();
    },
  );

  it('rejects unauthorized reset requests', async () => {
    const response = await post(JSON.stringify({ desktopId, accountId: 'account' }), 'Bearer other');
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Pair with Spillway again.' });
    expect(spendReset).not.toHaveBeenCalled();
  });
});

describe('startMobileServer linking', () => {
  const link = vi.fn(async (url: string) => ({ label: url, problems: [] }));
  let paired: string | null | false;
  let server: Awaited<ReturnType<typeof startMobileServer>>;
  const start = async (linker?: typeof link) => {
    link.mockClear();
    paired = 'phone';
    server = await startMobileServer(0, { authorize: () => paired, confirm: async () => true }, overview, undefined, undefined, undefined, undefined, linker);
  };
  afterEach(() => server.close());
  const post = async (body: string) => {
    const response = await fetch(`${server.url}${MOBILE_LINK_PATH}`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body });
    return { status: response.status, reply: await response.json() as unknown };
  };

  it('links the Spillway whose sign-in link the phone sent, and reports a failure', async () => {
    await start(link);
    expect(await post('{"link":"http://box/#login=code"}')).toEqual({ status: 200, reply: { label: 'http://box/#login=code', problems: [] } });
    link.mockRejectedValueOnce(new Error('This sign-in link expired or was already used'));
    expect(await post('{"link":"x"}')).toEqual({ status: 200, reply: { error: 'This sign-in link expired or was already used' } });
  });

  it.each(['{', 'null', '{}', '{"link":1}'])('rejects invalid link body %s', async (body) => {
    await start(link);
    expect((await post(body)).status).toBe(400);
    expect(link).not.toHaveBeenCalled();
  });

  it('refuses unpaired phones, the shared key of older pairings, and headless', async () => {
    await start(link);
    paired = false;
    expect((await post('{"link":"x"}')).status).toBe(401);
    paired = null;
    expect((await post('{"link":"x"}')).reply).toEqual({ error: 'Pair this iPhone again to link Spillways.' });
    expect(link).not.toHaveBeenCalled();
    await server.close();
    await start();
    expect((await post('{"link":"x"}')).reply).toEqual({ error: expect.stringContaining('headless') });
  });
});

describe('startMobileServer desktop info', () => {
  it('describes the desktop to each phone with its own pairing date', async () => {
    const phones: Record<string, string> = { 'Bearer a': 'phone-a', 'Bearer b': 'phone-b' };
    const pairedAt: Record<string, number> = { 'phone-a': 1, 'phone-b': 2 };
    const about = (phoneId: string | null): MobileDesktopInfo => ({
      app: 'Spillway Dev', dev: true, version: '0.1.2', build: 'abc1234', modified: false, machine: 'AMD', pairedAt: phoneId ? pairedAt[phoneId]! : null,
    });
    const callers = { authorize: (header: string) => phones[header] ?? false, confirm: async () => true };
    const server = await startMobileServer(0, callers, async () => ({ fetchedAt: 0 }) as MobileSnapshot, undefined, undefined, undefined, about);
    try {
      const read = async (authorization: string) =>
        (await (await fetch(`${server.url}${MOBILE_PATH}`, { headers: { authorization } })).json() as MobileSnapshot).desktop;
      expect(await read('Bearer a')).toEqual(about('phone-a'));
      expect(await read('Bearer b')).toEqual(about('phone-b'));
    } finally {
      await server.close();
    }
  });
});

it('accepts a full offline queue of in-place dismissals without raising other POST limits', async () => {
  const dismiss = vi.fn(() => []);
  const srv = await startMobileServer(0, access, overview, undefined, undefined, async () => ({} as never), undefined, undefined, dismiss);
  try {
    const items = Array.from({ length: MAX_DISMISSED_EARLY_RESETS }, (_, i) => ({
      provider: 'claude', accountKey: 'a'.repeat(64), windowKey: 'seven_day', resetAt: Date.now() + i, detectedAt: Date.now(), inPlace: true,
    }));
    const post = (url: string, body: string) => fetch(srv.url + url, { headers, method: 'POST', body });
    const body = JSON.stringify({ items });
    expect((await post(MOBILE_DISMISS_EARLY_RESETS_PATH, body)).status).toBe(200);
    expect(dismiss).toHaveBeenCalledWith(items);
    expect((await post(MOBILE_RESET_CREDIT_PATH, body)).status).toBe(413);
  } finally { await srv.close(); }
});
