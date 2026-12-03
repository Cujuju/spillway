import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MOBILE_UI_PATH } from '@shared/mobileCompanion';
import { startMobileServer } from './mobileServer';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('startMobileServer UI serving', () => {
  const access = { authorize: (header: string) => header === 'Bearer ok' ? null : false, confirm: async () => true };
  const overview = async () => ({} as never);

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
      const first = await fetch(`${srv.url}${MOBILE_UI_PATH}`, { headers: { authorization: 'Bearer ok' } });
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ javascript: 'console.log("v1");', stylesheet: 'body { color: red; }' });

      // Rebuild mobile UI on disk while server stays running: next request sees v2 immediately.
      writeFileSync(jsPath, 'console.log("v2");');
      writeFileSync(cssPath, 'body { color: blue; }');

      const second = await fetch(`${srv.url}${MOBILE_UI_PATH}`, { headers: { authorization: 'Bearer ok' } });
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual({ javascript: 'console.log("v2");', stylesheet: 'body { color: blue; }' });
    } finally {
      await srv.close();
    }
  });

  it('keeps packaged static bundles cached in memory', async () => {
    const srv = await startMobileServer(0, access, overview, { javascript: 'cached', stylesheet: 'cached-css' });
    try {
      const res = await fetch(`${srv.url}${MOBILE_UI_PATH}`, { headers: { authorization: 'Bearer ok' } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ javascript: 'cached', stylesheet: 'cached-css' });
    } finally {
      await srv.close();
    }
  });
});
