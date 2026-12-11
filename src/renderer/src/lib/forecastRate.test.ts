import { describe, expect, it } from 'vitest';
import type { Credential, HistorySample, WindowSummary } from '@shared/types';
import { forecastRate, sustainedForecastRate } from './forecastRate';
import { project } from './forecast';
import { NO_SESSION_VALUES, poolShares } from './poolCapacity';

const H = 3_600_000;
const NOW = Date.parse('2026-10-25T00:00:00Z');
const KEY = 'window';
const shares = new Map([['a', { share: 1, cost: { [KEY]: 1 } }]]);
const iso = (t: number) => new Date(t).toISOString();
function fixture(duration: number, elapsed: number, used: number) {
  const credentials = [{
    id: 'a', priority: 0, weight: 1, preferred: false, cooldownUntil: null,
    windows: [{ key: KEY, usedPercent: used, resetsAt: iso(NOW + duration - elapsed), durationMs: duration, resetCadence: 'on_use', scoped: false }],
  }] as Credential[];
  const samples: HistorySample[] = [{ at: iso(NOW - elapsed), used: { a: { [KEY]: 0 } } }, { at: iso(NOW), used: { a: { [KEY]: used } } }];
  const summary = (peak: number): WindowSummary => ({
    credentialId: 'a', key: KEY, resetAt: NOW - elapsed, endedAt: null, peak, exhaustedAt: null,
    firstSampleAt: NOW - elapsed - duration, lastSampleAt: NOW - elapsed,
  });
  const rate = (summaries: WindowSummary[], history: HistorySample[] = []) => forecastRate(history, summaries, credentials, KEY, shares, NOW, 24);
  const projection = (summaries: WindowSummary[], history: HistorySample[] = []) => project(credentials, KEY, rate(summaries, history) ?? 0, NOW, 1, 'fill-first', shares);
  return { rate, projection, summary, credentials, samples };
}

describe('forecastRate', () => {
  it('T1: weekly use still forecasts drain without samples in the last hour', () => {
    const f = fixture(168 * H, 26 * H, 6);
    const history = [{ at: iso(NOW - 2 * H), used: { a: { [KEY]: 6 } } }];
    expect(f.rate([], history)).toBeCloseTo(6 / 26);
    const forecast = f.projection([], history).accounts.get('a')!;
    expect(forecast.runsOutAt).toBeNull();
    expect(100 - forecast.endsAtPercent).toBeLessThan(70);
  });
  it('T2: a real burst overrides quiet finished windows', () => {
    const f = fixture(5 * H, H / 6, 40);
    const p = f.projection([f.summary(48), f.summary(52)]);
    expect(p.accounts.get('a')?.runsOutAt).toBeGreaterThan(NOW);
    expect(p.accounts.get('a')?.runsOutAt).toBeLessThan(NOW + 5 * H - H / 6);
    expect(p.accounts.get('a')?.runsOutAt).toBe(p.stuck?.at);
  });
  it('T3: tiny early weekly use stays near the historical pace', () => {
    const f = fixture(168 * H, H / 4, 1);
    const forecast = f.projection([f.summary(58), f.summary(62)]).accounts.get('a')!;
    expect(forecast.runsOutAt).toBeNull();
    expect(forecast.endsAtPercent).toBeGreaterThan(50);
    expect(forecast.endsAtPercent).toBeLessThan(75);
  });
  it('T4: an idle on-use window without a reset or prior contributes zero', () => {
    const f = fixture(5 * H, 0, 0);
    f.credentials[0]!.windows[0]!.resetsAt = null;
    expect(f.rate([])).toBe(0);
  });
  it('uses the historical pace before a short window first burns, independent of its age', () => {
    const early = fixture(5 * H, H, 0);
    const late = fixture(5 * H, 4 * H, 0);
    expect(early.rate([early.summary(60)], early.samples)).toBeCloseTo(12);
    expect(late.rate([late.summary(60)], late.samples)).toBeCloseTo(12);
  });
  it('tapers the short-window pace after observed inactivity and restores it when burn resumes', () => {
    const f = fixture(5 * H, 2 * H, 40);
    const history = [
      { at: iso(NOW - 2 * H), used: { a: { [KEY]: 0 } } },
      { at: iso(NOW - H), used: { a: { [KEY]: 40 } } },
      { at: iso(NOW), used: { a: { [KEY]: 40 } } },
    ];
    expect(f.rate([], history)).toBeLessThan(f.rate([], [])!);
    history[1]!.used.a[KEY] = 30;
    expect(f.rate([], history)).toBeCloseTo(f.rate([], [])!);
  });
  it('ignores observations from a different reset when inferring inactivity', () => {
    const f = fixture(5 * H, 2 * H, 40);
    const history = [
      { at: iso(NOW - 2 * H), used: { a: { [KEY]: 40 } }, resets: { a: { [KEY]: NOW + H } } },
      { at: iso(NOW), used: { a: { [KEY]: 40 } }, resets: { a: { [KEY]: NOW + 3 * H } } },
    ];
    const prior = [f.summary(60)];
    expect(f.rate(prior, history)).toBeCloseTo(f.rate(prior)!);
  });
  it('tolerates reset-timestamp jitter when inferring inactivity and excluding live samples from the prior', () => {
    const f = fixture(5 * H, 2 * H, 40);
    const resetAt = NOW + 3 * H;
    const history = [
      { at: iso(NOW - 2 * H - 2_000), used: { a: { [KEY]: 20 } }, resets: { a: { [KEY]: resetAt - 3_000 } } },
      { at: iso(NOW - H), used: { a: { [KEY]: 40 } }, resets: { a: { [KEY]: resetAt - 2_000 } } },
      { at: iso(NOW), used: { a: { [KEY]: 40 } }, resets: { a: { [KEY]: resetAt } } },
    ];
    // Live-window sample at start - 2s with matching reset must not enter the fallback prior, and 1h idle must taper.
    expect(f.rate([], history)).toBeCloseTo(20 * Math.exp(-1 / 1.25));
  });
  it('bounds short-window idle taper by the latest confirming sample rather than missing polls', () => {
    const f = fixture(5 * H, 2 * H, 40);
    const history = [
      { at: iso(NOW - 2 * H), used: { a: { [KEY]: 40 } } },
      { at: iso(NOW - 2 * H + 5 * 60_000), used: { a: { [KEY]: 40 } } },
    ];
    expect(f.rate([], history)).toBeCloseTo(20 * Math.exp(-(5 / 60) / 1.25));
  });
  it('uses the current window without any history', () => {
    const f = fixture(5 * H, H / 6, 40);
    expect(f.rate([])).toBeCloseTo(240);
    expect(f.rate([f.summary(50)])).toBeCloseTo((40 + 10 * 0.5) / (1 / 6 + 0.5));
  });
  it('uses shares to express account rates as pool percent per hour', () => {
    const f = fixture(5 * H, H / 6, 40);
    expect(forecastRate([], [], f.credentials, KEY, new Map([['a', { share: 0.25, cost: { [KEY]: 4 } }]]), NOW, 24)).toBeCloseTo(60);
  });
  it('excludes unfinished summaries from the baseline', () => {
    const f = fixture(5 * H, H / 6, 40);
    expect(f.rate([{ ...f.summary(1), resetAt: NOW + H }])).toBeCloseTo(240);
  });
  it('uses dashboard lookback consumption as the prior when no finished window exists', () => {
    const f = fixture(5 * H, H / 6, 40);
    const history = [
      { at: iso(NOW - 48 * H), used: { a: { [KEY]: 0 } } },
      { at: iso(NOW - 4 * H), used: { a: { [KEY]: 10 } } },
      { at: iso(NOW - 2 * H), used: { a: { [KEY]: 20 } } },
      { at: iso(NOW + H), used: { a: { [KEY]: 100 } } },
    ];
    expect(f.rate([], history)).toBeCloseTo((40 + 5 * 0.5) / (1 / 6 + 0.5));
    expect(f.rate([f.summary(50)], history)).toBeCloseTo((40 + 10 * 0.5) / (1 / 6 + 0.5));
  });
  it('weights finished-window rates by exposure through exhaustion', () => {
    const f = fixture(5 * H, 0, 0);
    const burst = { ...f.summary(100), exhaustedAt: NOW - 4.5 * H };
    const steady = fixture(5 * H, 5 * H, 50).summary(50);
    expect(f.rate([burst, steady])).toBeCloseTo(150 / 5.5);
  });
  it.each([{ duration: 5 * H, elapsed: 2 * H }, { duration: 168 * H, elapsed: 48 * H }])(
    'uses live-window samples as the fallback only without a current pace ($duration ms)',
    ({ duration, elapsed }) => {
      const f = fixture(duration, elapsed, 42);
      const history = [{ at: iso(NOW - H), used: { a: { [KEY]: 30 } } }, f.samples[1]!];
      expect(f.rate([], history)).toBeCloseTo(42 / (elapsed / H));
      f.credentials[0]!.windows[0]!.usedPercent = null;
      expect(f.rate([], history)).toBeCloseTo(12);
    },
  );
  it('counts consumption across resets in the history prior', () => {
    const f = fixture(5 * H, H / 6, 40);
    const history = [
      { at: iso(NOW - 4 * H), used: { a: { [KEY]: 80 } }, resets: { a: { [KEY]: NOW - 3 * H } } },
      { at: iso(NOW - 2 * H), used: { a: { [KEY]: 20 } } },
    ];
    expect(f.rate([], history)).toBeCloseTo((40 + 10 * 0.5) / (1 / 6 + 0.5));
  });
  it.each(['reset', 'duration', 'usage', 'elapsed'])("uses the prior alone without valid current %s", (missing) => {
    const f = fixture(5 * H, H / 6, 40);
    const window = f.credentials[0]!.windows[0]!;
    if (missing === 'reset') window.resetsAt = null;
    if (missing === 'duration') window.durationMs = null;
    if (missing === 'usage') window.usedPercent = null;
    if (missing === 'elapsed') window.resetsAt = iso(NOW + 5 * H);
    expect(f.rate([], f.samples)).toBeCloseTo(240);
  });
  it('uses finished windows alone when the current window has no reset', () => {
    const f = fixture(5 * H, H / 6, 0);
    f.credentials[0]!.windows[0]!.resetsAt = null;
    expect(f.rate([f.summary(50)])).toBeCloseTo(10);
  });
  it('returns null only when no account has usage or prior evidence', () => {
    const f = fixture(5 * H, H / 6, 0);
    expect(f.rate([])).toBe(0);
    f.credentials[0]!.windows[0]!.usedPercent = null;
    expect(f.rate([])).toBeNull();
    expect(f.rate([f.summary(0)])).toBe(0);
  });
  it('keeps an observation slightly before nominal start when its reset matches within tolerance', () => {
    const f = fixture(5 * H, 2 * H, 40);
    const reset = NOW + 3 * H;
    const start = reset - 5 * H;
    const history: HistorySample[] = [
      { at: iso(start - 2000), used: { a: { [KEY]: 40 } }, resets: { a: { [KEY]: reset - 2000 } } },
      { at: iso(NOW), used: { a: { [KEY]: 40 } }, resets: { a: { [KEY]: reset } } },
    ];
    expect(f.rate([], history)).toBeCloseTo(20 * Math.exp(-(2 * H + 2000) / (1.25 * H)));
  });
});

describe('sustainedForecastRate', () => {
  it('aligns 5-hour and weekly projections on the same weekly exhaustion time', () => {
    // 5-hour runs hot (20%/h), weekly runs steady (1%/h), history ratio is 5:1.
    const credentials = [{
      id: 'a', priority: 0, weight: 1, preferred: false, cooldownUntil: null, disabled: false, plan: null,
      windows: [
        { key: 'five_hour', usedPercent: 20, resetsAt: iso(NOW + 4 * H), durationMs: 5 * H, resetCadence: 'on_use', scoped: false, status: 'allowed' },
        { key: 'seven_day', usedPercent: 30, resetsAt: iso(NOW + 138 * H), durationMs: 168 * H, resetCadence: 'fixed', scoped: false, status: 'allowed' },
      ],
    }] as Credential[];
    const samples: HistorySample[] = [
      { at: iso(NOW - 30 * H), used: { a: { five_hour: 0, seven_day: 0 } } },
      { at: iso(NOW), used: { a: { five_hour: 50, seven_day: 10 } } },
    ];
    const fiveShares = poolShares(samples, credentials, 'five_hour', NO_SESSION_VALUES);
    const weekShares = poolShares(samples, credentials, 'seven_day', NO_SESSION_VALUES);
    const weekRate = sustainedForecastRate(samples, [], credentials, 'seven_day', weekShares, 'seven_day', weekShares, NOW, 24)!;
    const fiveRate = sustainedForecastRate(samples, [], credentials, 'five_hour', fiveShares, 'seven_day', weekShares, NOW, 24)!;
    expect(weekRate).toBeCloseTo(1);
    expect(fiveRate).toBeCloseTo(5);

    const weekProj = project(credentials, 'seven_day', weekRate, NOW, 96, 'soonest-reset', weekShares);
    const fiveProj = project(credentials, 'five_hour', fiveRate, NOW, 96, 'soonest-reset', fiveShares);
    const weekZero = weekProj.points.find((p) => p.remaining <= 0)?.t;
    const fiveZero = fiveProj.points.find((p) => p.remaining <= 0)?.t;
    expect(weekZero).toBe(weekProj.accounts.get('a')?.runsOutAt);
    expect(fiveZero).toBe(weekZero);
  });

  it('keeps 5-hour and weekly outage projections consistent during short-window inactivity', () => {
    const credentials = [{
      id: 'a', priority: 0, weight: 1, preferred: false, cooldownUntil: null, disabled: false, plan: null,
      windows: [
        { key: 'five_hour', usedPercent: 99, resetsAt: iso(NOW + H), durationMs: 5 * H, resetCadence: 'on_use', scoped: false, status: 'allowed' },
        { key: 'seven_day', usedPercent: 30, resetsAt: iso(NOW + 138 * H), durationMs: 168 * H, resetCadence: 'fixed', scoped: false, status: 'allowed' },
      ],
    }] as Credential[];
    const samples: HistorySample[] = [
      { at: iso(NOW - 30 * H), used: { a: { five_hour: 0, seven_day: 0 } } },
      { at: iso(NOW - 2 * H), used: { a: { five_hour: 99, seven_day: 30 } } },
      { at: iso(NOW), used: { a: { five_hour: 99, seven_day: 30 } } },
    ];
    const fiveShares = poolShares(samples, credentials, 'five_hour', NO_SESSION_VALUES);
    const weekShares = poolShares(samples, credentials, 'seven_day', NO_SESSION_VALUES);
    const weekRate = sustainedForecastRate(samples, [], credentials, 'seven_day', weekShares, 'seven_day', weekShares, NOW, 48)!;
    const fiveRate = sustainedForecastRate(samples, [], credentials, 'five_hour', fiveShares, 'seven_day', weekShares, NOW, 48)!;
    const weekProj = project(credentials, 'seven_day', weekRate, NOW, 4, 'soonest-reset', weekShares);
    const fiveProj = project(credentials, 'five_hour', fiveRate, NOW, 4, 'soonest-reset', fiveShares);
    expect(fiveProj.stuck?.at).toBe(weekProj.stuck?.at);
    expect(fiveProj.stuck?.until).toBe(weekProj.stuck?.until);
  });

  it('keeps scoped windows on their own forecast rate', () => {
    const credentials = [{
      id: 'a', priority: 0, weight: 1, preferred: false, cooldownUntil: null, disabled: false, plan: null,
      windows: [
        { key: 'five_hour', usedPercent: 10, resetsAt: iso(NOW + 4 * H), durationMs: 5 * H, resetCadence: 'on_use', scoped: false, status: 'allowed' },
        { key: 'seven_day', usedPercent: 50, resetsAt: iso(NOW + 118 * H), durationMs: 168 * H, resetCadence: 'fixed', scoped: false, status: 'allowed' },
        { key: 'seven_day_fable', usedPercent: 10, resetsAt: iso(NOW + 118 * H), durationMs: 168 * H, resetCadence: 'fixed', scoped: true, status: 'allowed' },
      ],
    }] as Credential[];
    const samples: HistorySample[] = [
      { at: iso(NOW - 50 * H), used: { a: { five_hour: 0, seven_day: 0, seven_day_fable: 0 } } },
      { at: iso(NOW), used: { a: { five_hour: 50, seven_day: 25, seven_day_fable: 10 } } },
    ];
    const scopedShares = poolShares(samples, credentials, 'seven_day_fable', NO_SESSION_VALUES);
    const weekShares = poolShares(samples, credentials, 'seven_day', NO_SESSION_VALUES);
    expect(sustainedForecastRate(samples, [], credentials, 'seven_day_fable', scopedShares, 'seven_day', weekShares, NOW, 24)).toBeCloseTo(10 / 50);
  });
});
