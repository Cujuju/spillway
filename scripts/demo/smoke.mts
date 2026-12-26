/** `pnpm smoke`: boots the built app on a throwaway profile and the fake proxy, opens every page and tab, queries the agent API; fails on a crash or renderer error. */

import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import type { TLSSocket } from 'node:tls';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AGENT_API_FILE, SESSION_USAGE_PATH, type AgentApiDiscovery, type SessionSetReport } from '../../src/shared/sessionUsage.ts';
import type { MobileLan, MobilePairing, MobileResetCreditReply, MobileServerStatus, MobileSnapshot } from '../../src/shared/mobileCompanion.ts';
import {
  MOBILE_CONFIRM_PATH, MOBILE_INVITE_HEADER, MOBILE_LAN_PIN, MOBILE_PATH, MOBILE_RESET_CREDIT_PATH, MOBILE_UI_PATH, type MobilePairingCode, type MobileUIBundle,
} from '../../src/shared/mobileCompanion.ts';
import { Cdp, freePort, sleep, until } from '@cujuju/electron-demo-screenshots';
import { launchDemo, type DemoApp } from './launch.mts';

/** Long enough for a page's first fetch to settle and throw if it is going to. */
const PAGE_SETTLE_MS = 1_000;
/** Yesterday and today put key usage in the first replay batch, even at midnight. */
const SMOKE_ACTIVITY_DAYS = 2;
/** A crash can drop DevTools before Node sees the app exit; a failing run waits this long for the exit code. */
const EXIT_EVENT_GRACE_MS = 2_000;
const NAV_LABELS_JS = `[...document.querySelectorAll('button.nav-btn[aria-label]')].map((b) => b.getAttribute('aria-label'))`;
/** A page's header view tabs (Activity's Overview, Plans, …); smoke opens each one. */
const VIEW_TABS = '.header-tabs [role="tab"]';
/** A tab also shows a live figure, so its label identifies it. */
const VIEW_TAB_LABEL = '.view-tab-label';
const VIEW_TAB_LABELS_JS = `[...document.querySelectorAll(${JSON.stringify(VIEW_TABS)})].map((t) => t.querySelector('${VIEW_TAB_LABEL}').textContent)`;

interface ExceptionThrown { exceptionDetails: { text: string; exception?: { description?: string } } }

async function checkDashboard(cdp: Cdp): Promise<void> {
  const keyButton = 'button[aria-label="Show API key consumption"]';
  const bars = 'svg[aria-label="Daily API key tokens"] path';
  const waitForSelector = (selector: string) => cdp.eval(`new Promise((resolve) => {
    const observer = new MutationObserver(check);
    function check() {
      if (document.querySelector(${JSON.stringify(selector)})) {
        observer.disconnect();
        resolve();
      }
    }
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    check();
  })`).catch((cause: unknown) => { throw new Error(`Waiting for ${selector}`, { cause }); });
  await waitForSelector(keyButton);
  await waitForSelector('.pool-charts .quota-now-point');
  const dashboard = await cdp.eval<boolean>(`(() => {
    const shell = document.querySelector('.shell');
    const point = document.querySelector('.pool-charts .quota-now-point');
    const projection = point.ownerSVGElement.querySelector('.quota-projection');
    return getComputedStyle(shell).backgroundImage.includes('radial-gradient')
      && projection?.width.baseVal.value > 0 && point.cx.baseVal.value === projection.x.baseVal.value;
  })()`);
  if (!dashboard) throw new Error('Expected theme lighting and a quota projection starting at the live reading');
  await cdp.eval(`document.querySelector(${JSON.stringify(keyButton)}).click()`);
  await waitForSelector(bars);
  await cdp.eval(`document.querySelector('button[aria-label="Back to the pool chart"]').click()`);
  await waitForSelector('.pool-charts');
  await cdp.eval(`document.querySelector('button[data-provider="claude"]').click()`);
  await waitForSelector('.pool-charts');
  await cdp.eval(`document.querySelector('.w-label-btn')?.click()`);
  await waitForSelector('.pool-charts');
  await cdp.eval(`document.querySelector('button[data-provider="gemini"]').click()`);
  await waitForSelector(bars);
  await cdp.eval(`document.querySelector('button.band-all').click()`);
}

/** Activity → Overview: a chart's header button folds it to its header and reopens it, keeping its place in the tab order. */
async function checkChartCollapse(cdp: Cdp): Promise<void> {
  const states = await cdp.eval<string[]>(`(async () => {
    const button = document.querySelector('.board-tile-head > button[aria-label="Collapse chart"]');
    const states = [];
    for (let press = 0; button && press < 2; press++) {
      button.click();
      await new Promise((resolve) => setTimeout(resolve, ${PAGE_SETTLE_MS}));
      const folded = !!button.closest('[data-tile-id]')?.hasAttribute('data-collapsed');
      states.push([button.isConnected && !button.disabled, folded, button.ariaExpanded, button.ariaLabel].join(' '));
    }
    return states;
  })()`);
  if (states.join() !== 'true true false Reopen chart,true false true Collapse chart') throw new Error(`Expected a chart to fold and reopen, got: ${states.join() || 'no collapse button'}`);
}

const PLUGIN_STORE_DIALOG = '.dialog.plugin-store-dialog';
/** Buttons after the second group heading ("Tags"); the first heads the status views. */
const PLUGIN_STORE_TAG_VIEWS = `${PLUGIN_STORE_DIALOG} .plugin-store-nav div.sidebar-group:nth-of-type(2) ~ .nav-btn`;
/** Names and sidebar labels wrap; any wider than its box is clipped or spills. */
const PLUGIN_STORE_OVERFLOW_JS = `(() => {
  const texts = [...document.querySelectorAll('${PLUGIN_STORE_DIALOG} :is(.plugin-store-name, .plugin-store-nav-label)')];
  return { checked: texts.length, clipped: texts.filter((e) => e.scrollWidth > e.clientWidth).map((e) => e.textContent) };
})()`;

/** Providers → Plugin store: every tag view opens, and no plugin name or sidebar label overflows. */
async function checkPluginStore(cdp: Cdp, errors: string[], exited: () => string | null): Promise<void> {
  const seen = errors.length;
  const fail = (step: string) => new Error(`plugin store, ${step}${errors.length > seen ? `: ${errors.slice(seen).join('\n')}` : ''}`);
  const truthy = (js: string) => () => cdp.eval<boolean>(js).then((ok) => ok || null);
  const overflowing = async (view: string) => {
    const { checked, clipped } = await cdp.eval<{ checked: number; clipped: string[] }>(PLUGIN_STORE_OVERFLOW_JS);
    if (!checked) throw fail(`${view} shows no plugin names or sidebar labels`);
    if (clipped.length) throw fail(`${view} overflows: ${clipped.join(', ')}`);
  };
  await until('the Plugin store button', truthy(`(() => {
    const button = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Plugin store' && !b.disabled);
    button?.click();
    return !!button;
  })()`), exited);
  const tags = await until('plugin store tag views', () => cdp.eval<string[]>(`[...document.querySelectorAll(${JSON.stringify(PLUGIN_STORE_TAG_VIEWS)})]
    .map((b) => b.querySelector('.plugin-store-nav-label').textContent)`).then((labels) => (labels.length && labels) || null), exited);
  await overflowing('All');
  for (const tag of tags) {
    await cdp.eval(`[...document.querySelectorAll(${JSON.stringify(PLUGIN_STORE_TAG_VIEWS)})]
      .find((b) => b.querySelector('.plugin-store-nav-label').textContent === ${JSON.stringify(tag)}).click()`);
    await sleep(PAGE_SETTLE_MS);
    const opened = await cdp.eval<boolean>(`(() => {
      const active = document.querySelector('${PLUGIN_STORE_DIALOG} .plugin-store-nav .nav-btn[aria-current="true"]');
      const rows = document.querySelectorAll('${PLUGIN_STORE_DIALOG} .plugin-store-row');
      return active?.querySelector('.plugin-store-nav-label').textContent === ${JSON.stringify(tag)}
        && rows.length === Number(active.querySelector('.plugin-store-count').textContent);
    })()`);
    if (errors.length > seen || !opened) throw fail(`the ${tag} view did not open`);
    await overflowing(tag);
  }
  await cdp.eval(`[...document.querySelectorAll('${PLUGIN_STORE_DIALOG} button')].find((b) => b.textContent === 'Done').click()`);
  await until('the plugin store to close', truthy(`!document.querySelector('${PLUGIN_STORE_DIALOG}')`), exited);
  if (errors.length > seen) throw fail('closing');
}

/** The agent API answers a live session-set query: the newest demo subagent's root, complete and with that subagent. */
async function checkAgentApi(app: DemoApp, exited: () => string | null): Promise<void> {
  const root = app.data.events.findLast((e) => e.session_kind === 'subagent')?.parent_session_id;
  if (!root) throw new Error('the demo data has no subagent session');
  const { url, token } = await until('the agent API file', () => readFile(path.join(app.profile, AGENT_API_FILE), 'utf8').then((t) => {
    const parsed = JSON.parse(t) as Partial<AgentApiDiscovery>;
    return typeof parsed.url === 'string' && typeof parsed.token === 'string' && parsed.token ? { url: parsed.url, token: parsed.token } : null;
  }, () => null), exited);
  const query = `${url}${SESSION_USAGE_PATH}?session=${encodeURIComponent(root)}`;
  // Requests reach the database while pages open; poll until the tree is in, and name the last answer on failure.
  let last = 'none';
  await until('a complete agent API report with the subagent', async () => {
    const res = await fetch(query, { headers: { authorization: `Bearer ${token}` } });
    const body = await res.json() as { report?: SessionSetReport };
    last = `${res.status} ${JSON.stringify(body).slice(0, 500)}`;
    const r = body.report;
    return res.status === 200 && r?.status === 'complete' && r.total!.requests > 0 && r.sessions.some((s) => s.parentSessionId === root) ? true : null;
  }, exited).catch((e: unknown) => { throw new Error(`${String(e)}; last answer: ${last}`); });
}

/** A GET's status over the desktop's LAN listener; rejects unless the certificate matches the pairing's pin. */
function lanGet(lan: MobileLan, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    let pin = '';
    const req = httpsRequest({ host: '127.0.0.1', port: lan.port, path, headers, rejectUnauthorized: false, agent: false }, (res) => {
      res.resume();
      if (pin !== lan.pin) reject(new Error('LAN certificate does not match the pairing pin'));
      else resolve(res.statusCode ?? 0);
    });
    req.once('socket', (socket) => socket.once('secureConnect', () => {
      pin = createHash('sha256').update((socket as TLSSocket).getPeerCertificate().raw).digest('hex');
    }));
    req.once('error', reject);
    req.end();
  });
}

async function checkMobileLan(lan: MobileLan | undefined, headers: Record<string, string>, snapshot: MobileSnapshot): Promise<void> {
  if (!lan || !MOBILE_LAN_PIN.test(lan.pin) || !lan.port) throw new Error('pairing code has no LAN route');
  if (snapshot.lan?.pin !== lan.pin) throw new Error('snapshot does not report the LAN route');
  if (await lanGet(lan, MOBILE_PATH, {}) !== 401) throw new Error('LAN listener accepted an unauthenticated request');
  if (await lanGet(lan, MOBILE_PATH, headers) !== 200) throw new Error('paired phone could not read over the LAN listener');
  const plain = await fetch(`http://127.0.0.1:${lan.port}${MOBILE_PATH}`, { headers }).then((res) => res.status, () => 0);
  if (plain === 200) throw new Error('LAN listener served plain HTTP');
}

async function checkMobileApi(cdp: Cdp, exited: () => string | null): Promise<void> {
  const code = await until('the simulator pairing code', () =>
    cdp.eval<MobileServerStatus>('window.api.mobileStatus()').then((status) => status.simulatorPairing), exited);
  const decodePairing = (value: string) => JSON.parse(Buffer.from(value.split('.')[1]!, 'base64url').toString()) as MobilePairing;
  const { token: invitation, address, deviceId } = decodePairing(code);
  const url = address + MOBILE_PATH;
  const phoneHeaders = () => ({ authorization: `Bearer ${randomBytes(32).toString('base64url')}` });
  const headers = phoneHeaders();
  const anonymous = await fetch(url);
  if (anonymous.status !== 401) throw new Error('mobile API accepted an unauthenticated request');
  const addressUI = address + MOBILE_UI_PATH;
  if ((await fetch(addressUI)).status !== 401) throw new Error('mobile UI accepted an unauthenticated request');
  const confirm = (phone: typeof headers, invite: string) => fetch(address + MOBILE_CONFIRM_PATH, {
    headers: { ...phone, [MOBILE_INVITE_HEADER]: invite }, method: 'POST',
  });
  if ((await fetch(url, { headers })).status !== 401) throw new Error('unconfirmed pairing had access to mobile data');
  const confirmations = await Promise.all([confirm(headers, invitation), confirm(headers, invitation)]);
  if (confirmations.some((response) => !response.ok)) throw new Error('pairing confirmation failed');
  if ((await confirm(phoneHeaders(), invitation)).status !== 401) throw new Error('used QR code authorized a second phone');
  if ((await fetch(url, { headers: { authorization: `Bearer ${invitation}` } })).status !== 401) throw new Error('QR code had ongoing access to mobile data');
  const status = () => cdp.eval<MobileServerStatus>('window.api.mobileStatus()');
  if ((await status()).phones.filter((phone) => phone.id === deviceId).length !== 1) throw new Error('pairing was not recorded exactly once');
  const assets = await fetch(addressUI, { headers });
  if (!assets.ok) throw new Error(`mobile UI returned ${assets.status}`);
  const bundle = await assets.json() as MobileUIBundle;
  if (!bundle.javascript.includes('spillway-tab') || !bundle.stylesheet.includes('.provider-pool-row')) {
    throw new Error('mobile UI assets are missing');
  }
  const mutation = await fetch(url, { method: 'POST', headers });
  if (mutation.status !== 405) throw new Error('mobile API accepted a write');
  await until('paired quota and activity from the desktop', async () => {
    const res = await fetch(url, { headers });
    if (res.status !== 200) throw new Error(`mobile API returned ${res.status}`);
    const data = await res.json() as MobileSnapshot;
    if (data.buckets.some((bucket) => bucket.client || bucket.model)) throw new Error('mobile API exposed request dimensions');
    const accountIndexes = new Set(data.activityAccounts?.map((account) => account.authIndex));
    if (data.buckets.some((bucket) => bucket.authIndex !== null && !accountIndexes.has(bucket.authIndex))) {
      throw new Error('mobile API activity bucket has no matching account');
    }
    if (!['claude', 'codex'].every((provider) =>
      data.providerQuotaPools?.some((row) => row.provider === provider && row.columns.length === 2 && row.columns.every((column) => column.pool?.accounts)))) return null;
    for (const [id, label] of [['antigravity:gemini', '5h'], ['antigravity:thirdParty', 'Week']]) {
      if (!data.providerQuotaPools?.some((row) => row.provider === 'antigravity' && row.id === id &&
        row.columns.some((column) => column.label === label && column.pool?.accounts))) return null;
    }
    if (!data.watch?.pools.some((pool) => pool.readings.some((reading) => reading.left !== null) && pool.accounts.length > 0)) return null;
    return data.accounts.some((account) => account.windows.some((window) => window.usedPercent !== null)) &&
      data.buckets.some((bucket) => bucket.requests > 0 && bucket.outputTokens > 0) ? true : null;
  }, exited);

  const snapshot = await (await fetch(url, { headers })).json() as MobileSnapshot;
  await checkMobileLan(decodePairing(code).lan, headers, snapshot);
  const { accounts, desktopId } = snapshot;
  const grant = accounts.flatMap((a) => (a.resetCredits?.grants ?? []).filter((g) => g.applicable > 0).map((g) => ({ desktopId, accountId: a.id!, grantId: g.id })))[0];
  if (!grant) throw new Error('mobile API sent no usable reset grant');
  const spend = async (body: unknown) => (await fetch(address + MOBILE_RESET_CREDIT_PATH, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })).json() as Promise<MobileResetCreditReply>;
  const elsewhere = await spend({ ...grant, desktopId: 'another-desktop' });
  if (!('error' in elsewhere)) throw new Error('mobile reset spent on a desktop the phone was not showing');
  const unchosen = await spend({ desktopId, accountId: grant.accountId });
  if (!('error' in unchosen) || unchosen.error !== 'Choose a reset type first') throw new Error(`mobile reset spent without a grant: ${JSON.stringify(unchosen)}`);
  const spent = await spend(grant);
  if (!('outcome' in spent) || spent.outcome !== 'reset') throw new Error(`mobile reset failed: ${JSON.stringify(spent)}`);

  const issue = () => cdp.eval<MobilePairingCode>("window.api.mobilePairingCode('tailscale', 'https://spillway-pairing.example.ts.net')");
  const replaced = decodePairing((await issue()).code).token;
  const current = decodePairing((await issue()).code).token;
  const other = phoneHeaders();
  if ((await confirm(other, replaced)).status !== 401) throw new Error('replaced QR code could still pair');
  if (!(await confirm(other, current)).ok) throw new Error('second phone could not pair');
  await cdp.eval(`window.api.mobileRevokePhone(${JSON.stringify(deviceId)})`);
  if ((await fetch(url, { headers })).status !== 401 || (await confirm(headers, invitation)).status !== 401) throw new Error('revoked phone could still access or confirm its pairing');
  if (await lanGet(decodePairing(code).lan!, MOBILE_PATH, headers) !== 401) throw new Error('revoked phone could still read over the LAN listener');
  if (!(await fetch(url, { headers: other })).ok) throw new Error('revocation disconnected another phone');
}

/** Windows reports native crashes as NTSTATUS-style codes, which read as hex. */
const exitText = ({ exitCode, signalCode }: DemoApp['child']) =>
  exitCode === null ? String(signalCode) : `${exitCode}, 0x${(exitCode >>> 0).toString(16).toUpperCase()}`;

/** Copies any native crash dumps out of the scratch folder before `close()` deletes it. */
function keepCrashDumps(dir: string): string {
  const dumps = existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.dmp')) : [];
  if (!dumps.length) return 'no crash dump was written';
  const kept = mkdtempSync(path.join(tmpdir(), 'spillway-smoke-crash-'));
  for (const dump of dumps) copyFileSync(path.join(dir, dump), path.join(kept, path.basename(dump)));
  return `crash dumps kept in ${kept}`;
}

export async function smoke(): Promise<string[]> {
  const port = await freePort();
  const app = await launchDemo({ debuggingPort: port, clickhouse: true, mobile: true, activityDays: SMOKE_ACTIVITY_DAYS });
  const exited = () => (app.child.exitCode === null && app.child.signalCode === null ? null : `the app exited (${exitText(app.child)})`);
  try {
    const cdp = await Cdp.mainWindow(port, exited);
    const errors: string[] = [];
    cdp.on<ExceptionThrown>('Runtime.exceptionThrown', ({ exceptionDetails: d }) => errors.push(d.exception?.description ?? d.text));
    // A renderer crash throws nothing in the page; Inspector reports it.
    cdp.on('Inspector.targetCrashed', () => errors.push('the renderer crashed'));
    await cdp.send('Inspector.enable');
    await cdp.send('Runtime.enable');
    const pages = await until('the page navigation', () => cdp.eval<string[]>(NAV_LABELS_JS).then((labels) => (labels.length ? labels : null)), exited);
    await until('account usage from the proxy', () => cdp.eval<boolean>('window.api.usageLatest().then((u) => u.snapshot !== null)').then((ok) => ok || null), exited);
    // Pause delivery so the shared-history check can only see the synthetic remote source.
    await cdp.eval(`(async () => {
      const {config} = await window.api.clickhouseStatus();
      await window.api.clickhouseSave({...config, endpoint: ${JSON.stringify(app.clickhouse!.endpoint)}, enabled: true, deliveryPaused: true});
      const read = await window.api.activityHistory();
      if (read.state !== 'ok' || !read.buckets.length) throw new Error('Missing ClickHouse activity');
      const days = await window.api.activityDaySummaries({accounts: null, clients: null});
      const events = await window.api.activityDay(days.at(-1).day);
      if (!events.some(e => e.requestId.startsWith('older-demo-'))) throw new Error('Missing ClickHouse request day');
    })()`);
    app.clickhouse!.behavior.status = 503;
    try {
      await cdp.eval(`(async () => {
        const read = await window.api.activityHistory();
        const days = await window.api.activityDaySummaries({accounts: null, clients: null});
        if (read.state !== 'unavailable' || !days.length) throw new Error('Missing local fallback');
        const events = await window.api.activityDay(days.at(-1).day);
        if (events.some(e => e.requestId.startsWith('older-demo-'))) throw new Error('Stale ClickHouse data after failure');
      })()`);
    } finally { app.clickhouse!.behavior.status = 200; }
    await cdp.eval(`(async () => {
      if ((await window.api.activityHistory()).state !== 'ok') throw new Error('ClickHouse recovery failed');
    })()`);
    const opened: string[] = [];
    for (const page of pages) {
      const seenPage = errors.length;
      await cdp.eval(`document.querySelector('button.nav-btn[aria-label=${JSON.stringify(page)}]').click()`);
      if (page === 'Dashboard') await checkDashboard(cdp);
      await sleep(PAGE_SETTLE_MS);
      if (errors.length > seenPage) throw new Error(`opening ${page}: ${errors.slice(seenPage).join('\n')}`);
      if (page === 'Providers') await checkPluginStore(cdp, errors, exited);
      const tabs = await cdp.eval<string[]>(VIEW_TAB_LABELS_JS);
      for (const tab of tabs) {
        const seen = errors.length;
        const fail = (detail: string, cause?: unknown) => new Error(`opening ${page} → ${tab}: ${detail}`, { cause });
        const find = `[...document.querySelectorAll(${JSON.stringify(VIEW_TABS)})].find((t) => t.querySelector('${VIEW_TAB_LABEL}').textContent === ${JSON.stringify(tab)})`;
        await cdp.eval(`${find}.click()`).catch((cause: unknown) => { throw fail(errors.slice(seen).join('\n') || String(cause), cause); });
        await sleep(PAGE_SETTLE_MS);
        if (errors.length > seen) throw fail(errors.slice(seen).join('\n'));
        if (!await cdp.eval<boolean>(`${find}?.getAttribute('aria-selected') === 'true'`)) throw fail('the tab did not open');
        if (tab === 'Overview') await checkChartCollapse(cdp);
      }
      opened.push(tabs.length ? `${page} (${tabs.join(', ')})` : page);
    }
    await checkAgentApi(app, exited);
    await checkMobileApi(cdp, exited);
    cdp.close();
    const crash = exited();
    if (crash) throw new Error(crash);
    if (errors.length) throw new Error(`renderer failures:\n${errors.join('\n')}`);
    return opened;
  } catch (error) {
    // Any failure may follow a native crash; a renderer crash leaves the app running.
    await Promise.race([app.exited, sleep(EXIT_EVENT_GRACE_MS)]);
    const state = exited() ?? 'the app was still running';
    throw new Error(`${(error as Error).message}; ${state}; ${keepCrashDumps(app.crashDumps)}`, { cause: error });
  } finally {
    await app.close();
  }
}
