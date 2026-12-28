import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { quotaActivityContent } from '@shared/mobileQuotaActivity';
import { FIVE_HOUR_MS, WEEK_MS } from '@shared/quotaValue';
import type { Credential, LimitWindow } from '@shared/types';
import { QUOTA_FILL_SHARE } from '../renderer/src/lib/quotaColor';
import { NO_SESSION_VALUES } from '../renderer/src/lib/poolCapacity';
import { providerQuotas, quotaPoolRows } from './mobileProviderQuotaPools';
import { watchQuota } from './watchQuota';

const RESET = '2026-12-24T17:00:00Z';
const limit = (key: string, durationMs: number, usedPercent: number | null, status: LimitWindow['status'] = 'allowed'): LimitWindow =>
  ({ key, label: key, durationMs, usedPercent, status, resetsAt: RESET, scoped: false, resetCadence: 'fixed' });
const account = (id: string, provider: string, windows: LimitWindow[], extra: Partial<Credential> = {}): Credential => ({
  id, name: id, authIndex: id, provider, label: id, note: null, email: null, lastUsedAt: null, disabled: false, canRefresh: true,
  status: 'active', statusMessage: null, priority: 0, cooldownUntil: null, observedAt: null, nextPick: false, preferred: false,
  weight: 1, plan: null, resetCredits: null, windows, ...extra,
});
const quota = (credentials: Credential[], look: Partial<Parameters<typeof watchQuota>[1]> = {}) =>
  watchQuota(quotaPoolRows({ fetchedAt: '', strategy: '', credentials }, [], NO_SESSION_VALUES), { quotaAt: RESET, theme: 'dark', showEmails: false, ...look });

it('sends each provider with its accounts under their desktop names', () => {
  const { pools } = quota([
    account('a', 'claude', [limit('five_hour', FIVE_HOUR_MS, 8), limit('seven_day', WEEK_MS, 62)], { label: 'Work laptop' }),
    account('b', 'claude', [limit('five_hour', FIVE_HOUR_MS, 0), limit('seven_day', WEEK_MS, 26)], { label: 'someone@example.com' }),
    account('off', 'claude', [limit('seven_day', WEEK_MS, 0)], { disabled: true }),
  ]);
  expect(pools).toHaveLength(1);
  expect(pools[0]).toMatchObject({ id: 'claude', name: 'Claude', color: '#d97757' });
  expect(pools[0]!.readings.map((r) => r.label)).toEqual(['5h', 'Week']);
  expect(pools[0]!.accounts.map((a) => [a.id, a.label, a.readings.map((r) => r.left)])).toEqual([
    ['a', 'Work laptop', [92, 38]], ['b', '•••@example.com', [100, 74]],
  ]);
  expect(pools[0]!.accounts[0]!.readings[1]!.resetsAt).toBe(Date.parse(RESET) / 1000);
});

it('separates unreported, rejected and used-up windows', () => {
  const { pools } = quota([
    account('new', 'claude', [limit('five_hour', FIVE_HOUR_MS, null), limit('seven_day', WEEK_MS, 10)]),
    account('rejected', 'claude', [limit('five_hour', FIVE_HOUR_MS, 40, 'rejected'), limit('seven_day', WEEK_MS, 100)]),
  ]);
  const [fresh, spent] = pools[0]!.accounts;
  expect(fresh!.readings[0]).toMatchObject({ left: null, exhausted: false });
  expect(spent!.readings.map((r) => [r.left, r.exhausted])).toEqual([[0, true], [0, true]]);
});

it('shows rejected windows without measured usage on the account only', () => {
  const { pools } = quota([account('a', 'claude', [limit('seven_day', WEEK_MS, null, 'rejected')])]);
  expect(pools[0]!.readings[0]).toMatchObject({ left: null, exhausted: false });
  expect(pools[0]!.accounts[0]!.readings[0]).toMatchObject({ left: 0, exhausted: true, resetsAt: Date.parse(RESET) / 1000 });
});

it('drops unreported columns when the pool has another window', () => {
  const { pools: [gemini, thirdParty] } = quota([account('ag', 'antigravity', [limit('ag_gemini', FIVE_HOUR_MS, 20)])]);
  expect(gemini!.readings.map((r) => r.label)).toEqual(['5h']);
  expect(gemini!.accounts[0]!.readings.map((r) => r.label)).toEqual(['5h']);
  expect(thirdParty!.readings).toMatchObject([{ label: 'Week', left: null }]);
});

it('splits Antigravity into its two quota families', () => {
  const { pools } = quota([account('ag', 'antigravity', [
    limit('ag_summary:gemini-weekly', WEEK_MS, 20), { ...limit('ag_summary:3p-weekly', WEEK_MS, 40), scoped: true },
  ])]);
  expect(pools.map((p) => [p.id, p.name, p.accounts[0]!.readings[0]!.left])).toEqual([
    ['antigravity:gemini', 'Gemini', 80], ['antigravity:thirdParty', 'Claude & GPT', 60],
  ]);
});

it('orders providers as the dashboard does', () => {
  const week = [limit('seven_day', WEEK_MS, 10)];
  const { pools } = quota([account('g', 'antigravity', week), account('k', 'kimi', week), account('x1', 'xai', week), account('x2', 'xai', week), account('c', 'claude', week)]);
  expect(pools.map((p) => p.id)).toEqual(['claude', 'xai', 'antigravity:gemini', 'antigravity:thirdParty', 'kimi']);
});

it('colours readings from the desktop theme, using a light theme’s dark sibling', () => {
  const spent = [account('a', 'xai', [limit('seven_day', WEEK_MS, 100)])];
  const nord = quota(spent, { theme: 'nord' });
  expect(nord.colors).toMatchObject({ background: '#242933', card: '#2e3440', track: '#434c5e', text: '#eceff4' });
  // 83% of Nord's red over its background, as `--quota-fill` paints it.
  expect(nord.pools[0]!.accounts[0]!.readings[0]!.color).toBe('#a55761');
  expect(nord.pools[0]!.color).toBe('#eceff4');
  expect(quota(spent, { theme: 'latte' }).colors).toEqual(quota(spent, { theme: 'mocha' }).colors);
  expect(quota(spent, { theme: 'system' }).colors).toEqual(quota(spent, { theme: 'dark' }).colors);
});

it('fills gauges with the same share as desktop limit bars', () => {
  const tokens = readFileSync(new URL('../renderer/src/styles/tokens.css', import.meta.url), 'utf8');
  expect(tokens).toContain(`--quota-fill: color-mix(in srgb, var(--quota-color) ${QUOTA_FILL_SHARE}%, var(--color-background));`);
});

it('marks shorter readings as capped when weekly is exhausted across Watch, pools, and Live Activity', () => {
  const credentials = [
    account('a', 'claude', [limit('five_hour', FIVE_HOUR_MS, 10), limit('seven_day', WEEK_MS, 100)]),
  ];
  const rows = quotaPoolRows({ fetchedAt: '', strategy: '', credentials }, [], NO_SESSION_VALUES);
  const watch = watchQuota(rows, { quotaAt: RESET, theme: 'dark', showEmails: false });
  expect(watch.pools[0]!.readings[0]).toMatchObject({ label: '5h', left: 0, exhausted: true, capped: true, color: '#64748b' });
  expect(watch.pools[0]!.readings[1]).toMatchObject({ label: 'Week', left: 0, exhausted: true });
  expect(watch.pools[0]!.readings[1]!.capped).toBeUndefined();
  expect(watch.pools[0]!.accounts[0]!.readings[0]).toMatchObject({ label: '5h', left: 0, exhausted: true, capped: true });

  const pools = providerQuotas(rows);
  expect(pools[0]!.columns[0]).toMatchObject({ label: '5h', capped: true });
  expect(pools[0]!.columns[1]!.capped).toBeUndefined();

  const activity = quotaActivityContent({ providerQuotaPools: pools, quotaAt: RESET }, []);
  expect(activity.providers[0]!.readings).toEqual([
    { label: '5h', remaining: 0, capped: true },
    { label: 'Week', remaining: 0 },
  ]);
});

it('keeps Antigravity third-party pool uncapped when Gemini weekly is exhausted', () => {
  const credentials = [account('ag', 'antigravity', [
    limit('ag_summary:gemini-5h', FIVE_HOUR_MS, 10),
    limit('ag_summary:gemini-weekly', WEEK_MS, 100),
    { ...limit('ag_summary:3p-5h', FIVE_HOUR_MS, 10), scoped: true },
    { ...limit('ag_summary:3p-weekly', WEEK_MS, 30), scoped: true },
  ])];
  const { pools: [gemini, thirdParty] } = quota(credentials);
  expect(gemini!.readings[0]).toMatchObject({ label: '5h', left: 0, capped: true });
  expect(thirdParty!.readings[0]).toMatchObject({ label: '5h', left: 90 });
  expect(thirdParty!.readings[0]!.capped).toBeUndefined();
});
