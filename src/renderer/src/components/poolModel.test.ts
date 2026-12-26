import { createRoot, createSignal } from 'solid-js';
import { expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@shared/settings';
import type { HistorySample } from '@shared/types';
import { account, FIVE_H, H, iso, NOW, WEEK, win } from '../lib/forecast.fixture';
import { NO_SESSION_VALUES } from '../lib/poolCapacity';
import { durationChoices } from '../lib/poolWindows';

const [now, setNow] = createSignal(NOW);
const [samples, setSamples] = createSignal<HistorySample[]>([
  { at: iso(NOW - 2 * H), used: { 'weekly-only': { primary: 6 }, dual: { primary: 80, secondary: 16 } } },
  { at: iso(NOW - H), used: { 'weekly-only': { primary: 8 }, dual: { primary: 84, secondary: 18 } } },
]);
vi.mock('../store', () => ({
  now: () => now(), history: () => samples(), settings: () => DEFAULT_SETTINGS,
  forecastBuckets: () => [], windowSummaries: () => [], sessionValues: () => NO_SESSION_VALUES,
}));
const { createProviderPools } = await import('./poolModel');

const weeklyOnly = account('weekly-only', [win('primary', 10, 24 * H, WEEK)], { provider: 'codex' });
const dual = account('dual', [win('primary', 90, H, FIVE_H), win('secondary', 20, 24 * H, WEEK)], { provider: 'codex' });

it.each([['weekly-only first', [weeklyOnly, dual]], ['dual first', [dual, weeklyOnly]]] as const)(
  'pools each Codex account by window length when slot names disagree, %s', (_, credentials) => createRoot((dispose) => {
    const group = [...credentials];
    const pools = createProviderPools(() => ['codex'], () => group, () => durationChoices([group]), () => 'round-robin');
    const [short, week] = pools()[0]!.lines().map(({ lengthMs, model }) => ({
      lengthMs, accounts: model.segments().map((s) => s.id).sort(), remaining: model.summary()!.remaining,
      past: model.past().map((p) => p.remaining), rate: model.rate(), keys: [weeklyOnly, dual].map(model.keyOf),
    }));
    expect(short).toEqual({ lengthMs: FIVE_H, accounts: ['dual'], remaining: 10, past: [20, 16, 10], rate: 4, keys: [null, 'primary'] });
    expect(week).toEqual({ lengthMs: WEEK, accounts: ['dual', 'weekly-only'], remaining: 85, past: [89, 87, 85], rate: 2, keys: ['primary', 'secondary'] });
    dispose();
  }));

it('leaves samples older than the lookback unread on a minute tick, and rereads a replaced history', () => createRoot((dispose) => {
  const credentials = [account('a', [win('primary', 90, H, FIVE_H)])];
  let reads = 0;
  const old = (daysAgo: number, used: number): HistorySample => {
    const at = iso(NOW - daysAgo * 24 * H);
    return { get at() { reads++; return at; }, get used() { reads++; return { a: { primary: used } }; } };
  };
  const recent = { at: iso(NOW - H), used: { a: { primary: 80 } } };
  setSamples([old(9, 30), old(8, 40), recent]);
  const model = createProviderPools(() => ['claude'], () => credentials, () => durationChoices([credentials]), () => 'round-robin')()[0]!.lines()[0]!.model;
  expect(model.past().map((p) => p.remaining)).toEqual([70, 60, 20, 10]);

  reads = 0;
  setNow(NOW + 60_000);
  expect(model.past().at(-1)).toEqual({ t: NOW + 60_000, remaining: 10 });
  model.events();
  // One pass over the times finds the lookback, whatever the number of accounts and lines.
  expect(reads).toBe(2);

  reads = 0;
  const reopened = createProviderPools(() => ['claude'], () => credentials, () => durationChoices([credentials]), () => 'round-robin')()[0]!.lines()[0]!.model;
  expect(reopened.past()).toEqual(model.past());
  expect(reopened.events()).toEqual(model.events());
  expect(reads).toBe(0);

  setSamples([old(9, 35), old(8, 45), recent]);
  expect(model.past().map((p) => p.remaining)).toEqual([65, 55, 20, 10]);
  dispose();
}));

it('rechecks the live seed when an account with no samples changes between mounts', () => createRoot((dispose) => {
  setSamples([{ at: iso(NOW - H), used: {} }]);
  const open = (used: number) => {
    const group = [account('new', [win('primary', used, H, FIVE_H)])];
    return createProviderPools(() => ['claude'], () => group, () => durationChoices([group]), () => 'round-robin')()[0]!.lines()[0]!.model.past()[0]!.remaining;
  };
  expect(open(10)).toBe(90);
  expect(open(40)).toBe(60);
  dispose();
}));
