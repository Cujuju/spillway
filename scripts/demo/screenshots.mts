/** `pnpm demo --screenshots`: captures the demo app into docs/images/<page>-<scheme>.png over the DevTools Protocol. See docs/setup.md. */

import { resolve } from 'node:path';
import { captureScreenshots, type Cdp, overflowPixels, sleep, until } from '@cujuju/electron-demo-screenshots';
import { DARK_THEME, DEMO_WINDOW, launchDemo } from './launch.mts';

const PAGES = ['Dashboard', 'Activity', 'Providers'];
/** Every demo account must show here without scrolling. */
const FIT_PAGE = 'Dashboard';
const THEMES = [{ scheme: 'dark', theme: DARK_THEME }, { scheme: 'light', theme: 'light' }];
/** Charts and lists finish drawing well inside this after a page or theme change. */
const SETTLE_MS = 2_000;

const open = (cdp: Cdp, page: string) => cdp.eval(`document.querySelector('button.nav-btn[aria-label=${JSON.stringify(page)}]').click()`);

export function capture() {
  return captureScreenshots({
    viewport: DEMO_WINDOW,
    scrollContainer: 'main.page',
    outDir: resolve(import.meta.dirname, '../../docs/images'),
    schemes: THEMES,
    shots: PAGES.map(page => ({ name: page.toLowerCase(), page })),
    launch: debuggingPort => launchDemo({ debuggingPort }),
    async ready(cdp, app) {
      await until('account usage', () => cdp.eval<boolean>('window.api.usageLatest().then((u) => u.snapshot !== null)').then((ok) => ok || null));
      await until('stored requests', () =>
        cdp.eval<number>('window.api.activityTotals().then((t) => t.reduce((n, r) => n + r.requests, 0))').then((n) => (n >= app.proxy.eventCount ? n : null)));
      await open(cdp, FIT_PAGE);
      await sleep(SETTLE_MS);
      const overflow = await overflowPixels(cdp);
      if (overflow > 0) throw new Error(`${FIT_PAGE} overflows the demo window by ${overflow}px; raise DEMO_WINDOW.height in scripts/demo/launch.mts`);
    },
    setScheme: (cdp, { theme }) => cdp.eval(`window.api.getSettings().then((s) => window.api.setSettings({ ...s, general: { ...s.general, theme: ${JSON.stringify(theme)} } }))`),
    async open(cdp, { page }) {
      await open(cdp, page);
      if (page === 'Activity') {
        await until('Activity rows and comparison', async () =>
          (await cdp.eval<boolean>("!!document.querySelector('main .dense .cell-name') && !!document.querySelector('main table.cmp td.num')")) || null);
      }
    },
    afterLayout: () => sleep(SETTLE_MS),
  });
}
