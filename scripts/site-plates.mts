/** `pnpm site:plates [name…]`: photographs the demo app for the website (site/src/plates.ts), all plates by default. Run `pnpm build` first; needs `cwebp` on PATH. */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Cdp, freePort, sleep, until } from '@cujuju/electron-demo-screenshots';
import { launchDemo } from './demo/launch.mts';
import { MOBILE_CONFIRM_PATH, MOBILE_INVITE_HEADER, MOBILE_PATH, type MobilePairing } from '../src/shared/mobileCompanion.ts';
import { PHONE_PLATE, PLATES, type Plate } from '../site/src/plates.ts';

const ROOT = resolve(import.meta.dirname, '..');
const OUT = join(ROOT, 'site/public/plates');
/** A laptop-sized window keeps the app's text readable when a plate is scaled to the page. */
const DESKTOP = { width: 1440, height: 900 };
/** An iPhone screen without the app's native tab bar. */
const PHONE = { width: 402, height: 780 };
const PIXEL_RATIO = 2;
const WEBP_QUALITY = 80;
const SETTLE_MS = 2_000;
const HIDE_SCROLLBARS = '::-webkit-scrollbar { display: none }';
/** The key length phones generate (mobile/ios/Spillway/Pairing.swift). */
const PHONE_KEY_BYTES = 32;

const names = process.argv.slice(2);
const wanted = (name: string) => names.length === 0 || names.includes(name);

const pngDir = mkdtempSync(join(tmpdir(), 'spillway-plates-'));
const port = await freePort();
const app = await launchDemo({ debuggingPort: port, mobile: true });
const cleanUp = async () => { await app.close(); rmSync(pngDir, { recursive: true, force: true }); };
const cdp = await Cdp.mainWindow(port).catch(async (error: unknown) => { await cleanUp(); throw error; });

const resize = (size: typeof DESKTOP) => cdp.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: PIXEL_RATIO, mobile: false });
/** Clicks the element an expression finds, once it exists. */
const click = (find: string) => until(find, () => cdp.eval<boolean>(`(() => { const e = ${find}; e?.click(); return !!e; })()`).then((ok) => ok || null));
const query = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;

async function photograph(name: string): Promise<void> {
  await sleep(SETTLE_MS);
  const { data } = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
  const png = join(pngDir, `${name}.png`);
  writeFileSync(png, Buffer.from(data, 'base64'));
  execFileSync('cwebp', ['-quiet', '-q', String(WEBP_QUALITY), png, '-o', join(OUT, `${name}.webp`)]);
}

async function openPlate({ page, tab, select, scrollTo }: Plate): Promise<void> {
  await click(query(`button.nav-btn[aria-label="${page}"]`));
  if (tab) await click(`[...document.querySelectorAll('.header-tabs [role="tab"]')].find((t) => t.querySelector('.view-tab-label').textContent === ${JSON.stringify(tab)})`);
  if (select) await click(query(select));
  if (scrollTo) {
    await until(scrollTo, () => cdp.eval<boolean>(`!!${query(scrollTo)}`).then((ok) => ok || null));
    await cdp.eval(`${query(scrollTo)}.scrollIntoView({ block: 'start' })`);
  }
}

/** Pairs like the iPhone app, then opens the companion page with that snapshot behind its native bridge. */
async function openPhone(): Promise<void> {
  const code = await until('the pairing code', () => cdp.eval<string | null>('window.api.mobileStatus().then((s) => s.simulatorPairing ?? null)'));
  const { address, token } = JSON.parse(Buffer.from(code.split('.')[1]!, 'base64url').toString()) as MobilePairing;
  const headers = { authorization: `Bearer ${randomBytes(PHONE_KEY_BYTES).toString('base64url')}` };
  const paired = await fetch(address + MOBILE_CONFIRM_PATH, { method: 'POST', headers: { ...headers, [MOBILE_INVITE_HEADER]: token } });
  if (!paired.ok) throw new Error(`pairing returned ${paired.status}`);
  const snapshot: unknown = await until('the phone snapshot', async () => {
    const data = await (await fetch(address + MOBILE_PATH, { headers })).json() as { providerQuotaPools?: unknown[] };
    return data.providerQuotaPools?.length ? data : null;
  });
  const answers = {
    snapshot, displayOrder: null, activityStatus: { active: false, hidden: [] }, scanSupported: false, pendingPairingLink: null, resume: null,
    desktops: { desktops: [{ id: 'demo', name: 'Demo', transport: 'tailscale', state: 'connected' }], canPair: true, startPairing: false },
  };
  const bridge = `const answers = ${JSON.stringify(answers).replaceAll('<', '\\u003c')};
    window.webkit = { messageHandlers: { spillway: { postMessage: async ({ action }) => JSON.stringify(answers[action] ?? null) } } };`;
  // The bundle ships without its page, so one is written beside it for the photograph.
  const page = join(pngDir, 'phone.html');
  const asset = (file: string) => pathToFileURL(join(ROOT, 'out/mobile-ui', file)).href;
  writeFileSync(page, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="${asset('app.css')}"><style>${HIDE_SCROLLBARS}</style><div id="root"></div><script>${bridge}</script><script src="${asset('app.js')}"></script>`);
  await cdp.send('Page.navigate', { url: pathToFileURL(page).href });
}

try {
  mkdirSync(OUT, { recursive: true });
  await until('stored requests', () =>
    cdp.eval<number>('window.api.activityTotals().then((t) => t.reduce((n, r) => n + r.requests, 0))').then((n) => (n >= app.proxy.eventCount ? n : null)));
  await resize(DESKTOP);
  await cdp.eval(`document.head.append(Object.assign(document.createElement('style'), { textContent: ${JSON.stringify(HIDE_SCROLLBARS)} })), true`);
  for (const [name, plate] of Object.entries<Plate>(PLATES)) {
    if (!wanted(name)) continue;
    await openPlate(plate);
    await photograph(name);
  }
  if (wanted(PHONE_PLATE)) {
    await resize(PHONE);
    await openPhone();
    await photograph(PHONE_PLATE);
  }
} finally {
  cdp.close();
  await cleanUp();
}
