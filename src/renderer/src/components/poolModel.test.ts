import { createRoot } from 'solid-js';
import { expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@shared/settings';
import type { HistorySample } from '@shared/types';
import { account, FIVE_H, H, iso, NOW, WEEK, win } from '../lib/forecast.fixture';
import { NO_SESSION_VALUES } from '../lib/poolCapacity';
import { durationChoices } from '../lib/poolWindows';

const samples: HistorySample[] = [
  { at: iso(NOW - 2 * H), used: { 'weekly-only': { primary: 6 }, dual: { primary: 80, secondary: 16 } } },
  { at: iso(NOW - H), used: { 'weekly-only': { primary: 8 }, dual: { primary: 84, secondary: 18 } } },
];
vi.mock('../store', () => ({
  now: () => NOW, history: () => samples, settings: () => DEFAULT_SETTINGS,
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
