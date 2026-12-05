import { describe, expect, it } from 'vitest';
import { dateTime, dayTime } from '@/lib/format';
import type { MobileAccountGraph, MobilePastTimelineEntry, MobilePoolLineGraph, MobileQuotaGraphs, MobileQuotaMarker, MobileSeriesTuple } from '@shared/mobileCompanion';
import { RESET_GLYPH } from '@shared/resetTime';
import {
  availableGraphWindows, buildAccountChartSeries, buildPoolChartSeries, defaultGraphLineId, drainAxisMax, durationLineId,
  earlyResetBannerItems, earlyResetMarkersForAccount, earlyResetMarkersForLines, FIVE_HOUR_MS, FORECAST_HOUR_CHOICES,
  forecastLengthLabel, forecastOptionLabel, HOUR_MS, idleStretchNote, isIdleUntracked, pastWindowCoverage, pastWindowOutcome,
  poolLinesFor, sliceProjection, WEEK_MS,
} from './quotaGraphData';

const NOW = Date.parse('2026-12-05T18:00:00Z');
const FIVE_HOUR = `length:${FIVE_HOUR_MS}`;
const WEEKLY = `length:${WEEK_MS}`;
const SCOPED = 'scoped:fable';
const SPEND = 'scoped:spend';
const EMPTY_DURATION = 2 * HOUR_MS;
const FORECAST: readonly MobileSeriesTuple[] = [[NOW, 90], [NOW + HOUR_MS, 70], [NOW + 3 * HOUR_MS, 50]];
const HISTORY: MobileSeriesTuple[] = [[NOW - HOUR_MS, 95], [NOW, 90]];

function pool(provider: string, overrides: Partial<MobilePoolLineGraph> = {}): MobilePoolLineGraph {
  return {
    id: WEEKLY, provider, scoped: false, label: 'Weekly', durationMs: WEEK_MS, windowKeys: ['primary'],
    remaining: 90, past: HISTORY, future: [...FORECAST], drain: [[NOW, 5]], ...overrides,
  };
}

function account(id: string, primaryDuration: number): MobileAccountGraph {
  return {
    id, provider: 'codex', label: id, plan: null,
    windows: [{ key: 'primary', label: 'Primary', durationMs: primaryDuration, past: HISTORY }],
  };
}

function reset(accountId: string, t: number, overrides: Partial<MobileQuotaMarker> = {}): MobileQuotaMarker {
  return { t, provider: 'codex', accountId, windowKey: 'primary', label: 'Primary', aheadByMs: HOUR_MS, newResetAt: t + WEEK_MS, ...overrides };
}

function graphs(overrides: Partial<MobileQuotaGraphs> = {}): MobileQuotaGraphs {
  return {
    now: NOW, drainLookbackHours: 24, forecastHours: 4, maxGapMs: HOUR_MS,
    durations: [
      { value: String(EMPTY_DURATION), label: '2-hour', durationMs: EMPTY_DURATION },
      { value: String(FIVE_HOUR_MS), label: '5-hour', durationMs: FIVE_HOUR_MS },
      { value: String(WEEK_MS), label: 'Weekly', durationMs: WEEK_MS },
    ],
    pools: [
      pool('claude', { id: FIVE_HOUR, durationMs: FIVE_HOUR_MS }),
      pool('claude'),
      pool('claude', { id: SCOPED, scoped: true, label: 'Fable' }),
      pool('codex'),
      pool('codex', { id: SPEND, scoped: true, label: 'Spend limit' }),
      pool('codex', { id: SCOPED, scoped: true, label: 'Fable' }),
    ],
    accounts: [], earlyResets: [], ...overrides,
  };
}

describe('forecast data', () => {
  it('keeps exact boundary points and interpolates between forecast samples', () => {
    expect(sliceProjection(FORECAST, NOW, 1)).toEqual([
      { t: NOW, remaining: 90 }, { t: NOW + HOUR_MS, remaining: 70 },
    ]);
    expect(sliceProjection(FORECAST, NOW, 2).at(-1)).toEqual({ t: NOW + 2 * HOUR_MS, remaining: 60 });
    expect(sliceProjection(FORECAST, NOW, 4).at(-1)).toEqual({ t: NOW + 3 * HOUR_MS, remaining: 50 });
    expect(sliceProjection(FORECAST, NOW - HOUR_MS, 0)).toEqual([]);
  });

  it('formats forecast choices and gives drain peaks axis headroom', () => {
    expect(FORECAST_HOUR_CHOICES.map(forecastLengthLabel)).toEqual(['4h', '8h', '1d', '3d', '7d', '14d']);
    expect(FORECAST_HOUR_CHOICES.map(forecastOptionLabel)).toEqual([
      'Next 4 hours', 'Next 8 hours', 'Next 1 day', 'Next 3 days', 'Next 7 days', 'Next 14 days',
    ]);
    expect(drainAxisMax(0)).toBe(5);
    expect(drainAxisMax(6)).toBe(8);
  });
});

describe('graph windows', () => {
  it('requires an exact duration with a pool line', () => {
    const data = graphs();
    expect(durationLineId(data, FIVE_HOUR_MS)).toBe(FIVE_HOUR);
    expect(durationLineId(data, WEEK_MS)).toBe(WEEKLY);
    expect(durationLineId(data, WEEK_MS + 1)).toBeNull();
    expect(durationLineId(data, EMPTY_DURATION)).toBeNull();
    expect(durationLineId(undefined, WEEK_MS)).toBeNull();
  });

  it('selects matching pool lines and applies saved provider order', () => {
    const data = graphs();
    const providers = ['codex', 'missing'];
    expect(poolLinesFor(data, WEEKLY, 'all', providers).map((line) => line.provider)).toEqual(['codex', 'claude']);
    expect(poolLinesFor(data, WEEKLY, null).map((line) => line.provider)).toEqual(['claude', 'codex']);
    expect(poolLinesFor(data, WEEKLY, 'claude', providers)).toEqual([pool('claude')]);
    expect(poolLinesFor(data, FIVE_HOUR, 'codex')).toEqual([]);
  });

  it('lists populated durations before deduplicated scoped windows and defaults to Weekly', () => {
    const data = graphs();
    const windows = availableGraphWindows(data, 'all', ['codex', 'claude']);
    expect(windows).toEqual([
      { value: FIVE_HOUR, label: '5-hour', scoped: false, providers: ['claude'] },
      { value: WEEKLY, label: 'Weekly', scoped: false, providers: ['codex', 'claude'] },
      { value: SPEND, label: 'Spend limit', scoped: true, providers: ['codex'] },
      { value: SCOPED, label: 'Fable', scoped: true, providers: ['codex', 'claude'] },
    ]);
    expect(availableGraphWindows(data, 'codex')).toEqual([
      { value: WEEKLY, label: 'Weekly', scoped: false, providers: ['codex'] },
      { value: SPEND, label: 'Spend limit', scoped: true, providers: ['codex'] },
      { value: SCOPED, label: 'Fable', scoped: true, providers: ['codex'] },
    ]);
    expect(defaultGraphLineId(windows)).toBe(WEEKLY);
    expect(defaultGraphLineId(windows.filter((window) => window.scoped))).toBe(SPEND);
    expect(defaultGraphLineId(availableGraphWindows(undefined, null))).toBeNull();
  });
});

const colorOf = (provider: string) => `color-${provider}`;

describe('chart series and resets', () => {
  it('builds remaining and drain series from their respective tuples', () => {
    const lines = [pool('codex')];
    const metadata = { id: 'codex', label: 'CODEX', color: 'color-codex' };
    const labelOf = (provider: string) => provider.toUpperCase();
    expect(buildPoolChartSeries(lines, 'remaining', NOW, 1, colorOf, labelOf)).toEqual([{
      ...metadata, past: [{ t: NOW - HOUR_MS, remaining: 95 }, { t: NOW, remaining: 90 }],
      future: [{ t: NOW, remaining: 90 }, { t: NOW + HOUR_MS, remaining: 70 }],
    }]);
    expect(buildPoolChartSeries(lines, 'drain', NOW, 1, colorOf, labelOf)).toStrictEqual([{
      ...metadata, past: [{ t: NOW, remaining: 5 }], future: undefined,
    }]);
  });

  it('assigns the provider color to the longest account window and cycles shorter window colors', () => {
    const weekly = account('weekly', WEEK_MS);
    for (const hours of [12, 10, 8, 5]) {
      weekly.windows.push({ key: `${hours}h`, label: `${hours}-hour`, durationMs: hours * HOUR_MS, past: [] });
    }
    const series = buildAccountChartSeries(weekly, 'color-codex');
    expect(series[0]).toEqual({
      id: 'primary', label: 'Primary', color: 'color-codex', past: [{ t: NOW - HOUR_MS, remaining: 95 }, { t: NOW, remaining: 90 }],
    });
    expect(series.map((line) => line.color)).toEqual([
      'color-codex', 'var(--color-accent)', 'var(--color-amber)', 'var(--color-green)', 'var(--color-accent)',
    ]);
  });

  it('attaches Codex primary resets only to their matching duration line', () => {
    const weekly = account('weekly', WEEK_MS);
    const fiveHour = account('five-hour', FIVE_HOUR_MS);
    const weeklyReset = reset(weekly.id, NOW);
    const fiveHourReset = reset(fiveHour.id, NOW - HOUR_MS);
    const otherProvider = reset('claude-account', NOW, { provider: 'claude' });
    const otherWindow = reset(weekly.id, NOW, { windowKey: 'secondary' });
    const data = graphs({ accounts: [weekly, fiveHour], earlyResets: [weeklyReset, fiveHourReset, otherProvider, otherWindow] });
    const marker = { label: `${RESET_GLYPH} Early reset`, color: 'color-codex' };
    expect(earlyResetMarkersForLines(data, [pool('codex')], colorOf)).toEqual([{ ...marker, t: weeklyReset.t }]);
    expect(earlyResetMarkersForLines(data, [pool('codex', { id: FIVE_HOUR, durationMs: FIVE_HOUR_MS })], colorOf))
      .toEqual([{ ...marker, t: fiveHourReset.t }]);
    expect(earlyResetMarkersForLines(data, [pool('codex', { id: SCOPED, scoped: true })], colorOf))
      .toEqual([{ ...marker, t: weeklyReset.t }, { ...marker, t: fiveHourReset.t }]);
    expect(earlyResetBannerItems(data, 'claude')).toEqual([otherProvider]);
    expect(earlyResetBannerItems(data, 'all')).toEqual(data.earlyResets);
    expect(earlyResetBannerItems(data, null)).toEqual(data.earlyResets);
  });

  it('shows only the selected account’s charted window resets in their series colors', () => {
    const weekly = account('weekly', WEEK_MS);
    weekly.windows.push({ key: 'secondary', label: '5-hour', durationMs: FIVE_HOUR_MS, past: [] });
    const longest = reset(weekly.id, NOW);
    const shorter = reset(weekly.id, NOW - HOUR_MS, { windowKey: 'secondary' });
    const data = graphs({ earlyResets: [longest, shorter, reset(weekly.id, NOW, { windowKey: 'scoped' }), reset('other', NOW)] });
    const label = `${RESET_GLYPH} Early reset`;
    expect(earlyResetMarkersForAccount(data, weekly, 'color-codex')).toEqual([
      { t: longest.t, label, color: 'color-codex' }, { t: shorter.t, label, color: 'var(--color-accent)' },
    ]);
  });
});

describe('past windows', () => {
  const from = NOW - FIVE_HOUR_MS;
  const maxGapMs = HOUR_MS;
  const window = {
    kind: 'window', from, to: NOW, peak: 100, exhaustedAt: NOW - HOUR_MS, endedAt: null,
    firstSampleAt: from + 2 * HOUR_MS, lastSampleAt: NOW - 2 * HOUR_MS,
  } satisfies MobilePastTimelineEntry;

  it('describes exhaustion relative to the actual window end', () => {
    expect(pastWindowOutcome({ ...window, exhaustedAt: null })).toBe('Never ran out');
    const ranOut = `Ran out ${dayTime(window.exhaustedAt)} · 1h before`;
    expect(pastWindowOutcome(window)).toBe(`${ranOut} reset`);
    expect(pastWindowOutcome({ ...window, endedAt: NOW })).toBe(`${ranOut} it ended`);
  });

  it('notes late first readings and missing final readings beyond the gap tolerance', () => {
    expect(pastWindowCoverage(window, maxGapMs)).toEqual([
      `tracked from ${dateTime(window.firstSampleAt)}`, `last reading ${dateTime(window.lastSampleAt)}`,
    ]);
    expect(pastWindowCoverage(window, 2 * HOUR_MS)).toEqual([]);
  });

  it('distinguishes idle stretches that were tracked fully, partly, or too briefly', () => {
    const idle = { kind: 'idle', from, to: NOW, trackedMs: 4 * HOUR_MS } satisfies MobilePastTimelineEntry;
    const partlyTracked = { ...idle, trackedMs: 2 * HOUR_MS };
    expect(isIdleUntracked(idle, maxGapMs)).toBe(false);
    expect(isIdleUntracked(partlyTracked, maxGapMs)).toBe(true);
    expect(idleStretchNote(idle, maxGapMs)).toBe('No use for 5h');
    expect(idleStretchNote(partlyTracked, maxGapMs)).toBe('No use in 2h tracked · 3h not tracked');
    expect(idleStretchNote({ ...idle, trackedMs: maxGapMs }, maxGapMs)).toBe('Not tracked for 5h');
  });
});
