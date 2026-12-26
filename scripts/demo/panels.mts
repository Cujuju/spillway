/** Run after pnpm build with node --conditions=cujuju-source scripts/demo/panels.mts [--nav | --live | --reports]. */
import { Cdp, freePort, until } from '@cujuju/electron-demo-screenshots';
import { launchDemo, type DemoApp } from './launch.mts';
import type { FakeEvent } from './fixtures.mts';

// Odd sample counts for medians, with first opens reported separately.
const REVISITS = 5;
const LIVE_SAMPLES = 3;
const HISTORY_COPIES = 5;
const INGEST_TIMEOUT_MS = 60_000;
const CONTENT_TIMEOUT_MS = 10_000;
const pages = '.sidebar .nav-btn[aria-label]';
const tabs = '.header-tabs [role="tab"], .sectioned-nav .nav-btn';
const ready: Record<string, string> = {
  Dashboard: '.pool-charts .quota-now-point', Providers: '.key-list', Proxy: '.connection-fields', Logs: '.log-view',
  Settings: '.sectioned-body > :nth-child(2)', Help: '.sectioned-body > :nth-child(2)',
  Activity: '.activity-stats', Overview: '.activity-stats', Plans: '.plans-table', Waste: '.waste-card',
  Totals: '.period-summary', Requests: '.requests-card .day-toggle', Traces: '.trace-node',
  Drift: '.drift-rail', Thinking: '.think-title', Evals: '.eval-cases .empty-note',
};
const live = process.argv.includes('--live');

function copy(e: FakeEvent, id: string): FakeEvent {
  return { ...e, request_id: id + e.request_id, selection_id: id + e.selection_id, upstream_id: id + e.upstream_id,
    session_id: id + e.session_id, parent_session_id: e.parent_session_id && id + e.parent_session_id, turn_key: e.turn_key && id + e.turn_key };
}

const waitForRows = (cdp: Cdp, requests: number) => until('demo history', () => cdp.eval<number>(
  "window.api.activityDaySummaries({ accounts: null, clients: null, source: 'proxy' }).then(days => days.reduce((n,d) => n + d.requests,0))",
).then(n => n >= requests ? n : null), undefined, INGEST_TIMEOUT_MS);

async function reports(cdp: Cdp, app: DemoApp) {
  const { events } = app.data;
  for (let i = 1; i < HISTORY_COPIES; i++) {
    await app.proxy.append(events.map(e => copy(e, `copy-${i}-`)));
    console.log('Stored requests', await waitForRows(cdp, events.length * (i + 1)));
  }
  const from = Math.min(...events.map(e => Date.parse(e.at)));
  const to = Date.now();
  const day = (t: number) => {
    const date = new Date(t);
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  };
  const scope = { accounts: null, clients: null, source: 'proxy' };
  const range = { from, to, scope };
  const queries = {
    activityCompare: range, activityPlanMeasurements: 'fast', activityWaste: range, activityTotals: undefined,
    activityDaySummaries: scope, activityPage: { day: day(to), scope, failedOnly: false, before: null },
    traceQuery: { from: new Date(from).toISOString(), to: new Date(to).toISOString(), source: 'proxy' },
    driftQuery: { from: day(from), to: day(to), scope }, activityThinking: range, activityHealth: scope, evalList: undefined,
  };
  for (let round = 0; round <= REVISITS; round++) {
    for (const [name, query] of Object.entries(queries)) {
      const reportMs = await cdp.eval<number>(`(async () => {
        const start = performance.now();
        const result = await window.api.${name}(${JSON.stringify(query) ?? ''});
        if (result == null) throw new Error('Empty report');
        return performance.now() - start;
      })()`);
      console.log(JSON.stringify({ name, round, reportMs }));
    }
  }
}

const label = "b.querySelector('.view-tab-label')?.textContent ?? b.getAttribute('aria-label') ?? b.textContent";

async function navigate(cdp: Cdp, app: DemoApp) {
  const metrics = async () => {
    const { metrics } = await cdp.send<{ metrics: { name: string; value: number }[] }>('Performance.getMetrics');
    const duration = metrics.find(m => m.name === 'TaskDuration');
    if (!duration) throw new Error('Renderer task timing unavailable');
    return duration.value * 1000;
  };
  let sequence = 0;
  const update = async (name: string) => {
    const event = copy(app.data.events.at(-1)!, `live-${++sequence}-`);
    event.at = new Date().toISOString();
    // Each sample covers the request and the worker's coalesced bucket update through the next paint opportunity.
    await cdp.eval(`window.sampleDone = Promise.all([
      new Promise(resolve => {
        const stop = window.api.onActivity(e => { if (e.requestId === ${JSON.stringify(event.request_id)}) { stop(); resolve(); } });
      }),
      new Promise(resolve => {
        const stop = window.api.onActivityBuckets(() => { stop(); resolve(); });
      })
    ]).then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))); true`);
    const before = await metrics();
    await app.proxy.append([event]);
    await cdp.eval(`new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Missing live update')), ${CONTENT_TIMEOUT_MS});
      window.sampleDone.finally(() => clearTimeout(timer)).then(resolve, reject);
    })`);
    console.log(JSON.stringify({ name, updateCpuMs: await metrics() - before }));
  };
  const list = (selector: string) => cdp.eval<string[]>(`[...document.querySelectorAll('${selector}')].map(b => ${label})`);
  const open = async (round: number, page: string, tab?: string) => {
    const name = tab ? page + '/' + tab : page;
    const selector = tab && page !== 'Activity' ? ready[page] : ready[tab ?? page];
    if (!selector) throw new Error('No readiness check for ' + name);
    const timing = await cdp.eval<object | null>(`(async () => {
      const button = [...document.querySelectorAll('${tab ? tabs : pages}')].find(b => (${label}) === ${JSON.stringify(tab ?? page)});
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const start = performance.now();
      button.click();
      const clickMs = performance.now() - start;
      if (!button.matches('.active, [aria-selected=true]')) return null;
      const ready = () => {
        const root = ${page === 'Activity' ? "document.querySelector('.view-pane.shown')" : 'document'};
        if (!root?.querySelector('${selector}')) return false;
        // The health table can finish before the open day's first request. Only its locked time column opens an inspector.
        return !root.querySelector('.day-toggle[aria-expanded=true]') ||
          !!root.querySelector('.requests-card tbody button[title="Inspect request and response"]');
      };
      while (!ready()) {
        if (performance.now() - start > ${CONTENT_TIMEOUT_MS}) return null;
        await frame();
      }
      const contentMs = performance.now() - start;
      await frame();
      await frame();
      return {clickMs, contentMs, frameMs: performance.now() - start};
    })()`);
    if (!timing) throw new Error('Missing content for ' + name);
    if (!live) console.log(JSON.stringify({ name, round, ...timing }));
    else for (let i = 0; i < LIVE_SAMPLES; i++) await update(name);
  };
  const navigation = await list(pages);
  for (let round = 0; round <= (live ? 0 : REVISITS); round++) {
    for (const page of navigation) {
      if (round === 0 && page === 'Dashboard' && !live) continue;
      await open(round, page);
      // Start the next visit with the same selected tab.
      const sections = await list(tabs);
      if (sections.length) for (const tab of [...sections.slice(1), sections[0]!]) await open(round, page, tab);
    }
  }
}

const port = await freePort();
const start = performance.now();
const app = await launchDemo({ debuggingPort: port });
try {
  const cdp = await Cdp.mainWindow(port);
  try {
    const errors: unknown[] = [];
    cdp.on('Runtime.exceptionThrown', e => errors.push(e));
    await cdp.send('Runtime.enable');
    if (live) await cdp.send('Performance.enable', { timeDomain: 'threadTicks' });
    await until('Dashboard', () => cdp.eval<boolean>('!!document.querySelector(".pool-charts .quota-now-point")').then(ok => ok || null));
    console.log('Dashboard startup including fixture generation (ms)', Math.round(performance.now() - start));
    console.log('Stored requests', await waitForRows(cdp, app.data.events.length));
    if (process.argv.includes('--reports')) await reports(cdp, app);
    else await navigate(cdp, app);
    if (errors.length) throw new Error(JSON.stringify(errors));
  } finally { cdp.close(); }
} finally { await app.close(); }
