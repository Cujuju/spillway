import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { get, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { MOBILE_UI_HAVE_PARAM, MOBILE_UI_PATH, type MobileUIReply } from '@shared/mobileCompanion';
import { startMobileServer } from './mobileServer';

const versionPattern = /^[0-9a-f]{64}$/;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('startMobileServer UI serving', () => {
  const access = { authorize: (header: string) => header === 'Bearer ok' ? null : false, confirm: async () => true };
  const overview = async () => ({} as never);
  const headers = { authorization: 'Bearer ok' };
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
    { acceptEncoding: 'gzip', contentEncoding: 'gzip' },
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
