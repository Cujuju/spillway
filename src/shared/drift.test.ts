import { expect, it } from 'vitest';
import { emptyDecodeCounts } from './activityCounts';
import { DRIFT_BASELINE_DAYS, DRIFT_MIN_DAY_SAMPLES, DRIFT_MIN_SPREAD, DRIFT_MIN_SPREAD_FRACTION, driftPoints, driftValue, type DriftDay } from './drift';
import { normalizeCanary, CANARY_MAX_TARGETS } from './canary';
import { normalizeSettings } from './settings';
import { diffRequestSettings, parseRequestSettings } from './requestSettings';
const day = (value: number, replies = 30): DriftDay => ({ day: '2026-11-08', replies, failed: 0, observedAttempts: replies, outputTokens: value * replies, thinkingTokens: value * replies, thinkingKnown: replies, noThinking: 0, ttftSumMs: 0, ttftCount: 0, latencySumMs: 0, latencyCount: 0, ...emptyDecodeCounts() });
it('requires samples and a prior baseline, flags shifts and handles zero spread', () => {
  expect(driftValue(day(10, 29), 'outputPerReply')).toBeNull();
  const p = driftPoints([...Array.from({ length: 5 }, () => day(10)), day(100)], 'outputPerReply');
  expect(p[4]?.baseline).toBeNull(); expect(p[5]).toMatchObject({ baseline: 10, flagged: 'up', z: 9 });
  expect(driftPoints(Array.from({ length: 6 }, () => day(0)), 'outputPerReply')[5]?.z).toBe(0);
});
it('flags consecutive throughput drops against the two-week baseline', () => {
  const usual = { ...day(100), decodeTokens: 3_000, decodeMs: 30_000, decodeCount: DRIFT_MIN_DAY_SAMPLES };
  const slow = { ...usual, decodeMs: 60_000 };
  const days = [...Array.from({ length: DRIFT_BASELINE_DAYS }, () => usual), slow, slow];
  const points = driftPoints(days, 'decodeTokPerSec');
  expect(points.slice(-2)).toMatchObject([
    { value: 50, baseline: 100, flagged: 'down' },
    { value: 50, baseline: 100, flagged: 'down' },
  ]);
  expect(driftValue({ ...usual, decodeCount: DRIFT_MIN_DAY_SAMPLES - 1 }, 'decodeTokPerSec')).toBeNull();
  expect(driftValue({ ...usual, decodeMs: 0 }, 'decodeTokPerSec')).toBeNull();
});
it('gates each throughput metric by its own sample count', () => {
  const mixed = { ...day(0), decodeTokens: 3_000, decodeMs: 30_000, decodeCount: DRIFT_MIN_DAY_SAMPLES,
    measuredDecodeTokens: 1_500, measuredDecodeMs: 30_000, measuredDecodeCount: DRIFT_MIN_DAY_SAMPLES };
  expect(driftValue(mixed, 'decodeTokPerSec')).toBe(100);
  expect(driftValue(mixed, 'measuredTokPerSec')).toBe(50);
  expect(driftValue({ ...mixed, measuredDecodeCount: DRIFT_MIN_DAY_SAMPLES - 1 }, 'measuredTokPerSec')).toBeNull();
});
it('canonicalizes settings and describes differences', () => {
  const s = parseRequestSettings({ thinking: { type: 'adaptive' }, max_tokens: 128000, betas: ['z', 'a', 'a'] })!;
  expect(s.betas).toEqual(['a', 'z']); expect(parseRequestSettings({ messages: [] })).toBeNull();
  expect(diffRequestSettings(parseRequestSettings({ max_tokens: 64000 }), s)).toContain('max tokens 64,000 → 128,000');
});
it('normalizes canary defaults, intervals, target cap and app settings', () => {
  expect(normalizeSettings({}).canary).toEqual({ enabled: false, intervalHours: 24, targets: [] });
  const raw = { enabled: true, intervalHours: 7, targets: Array.from({ length: 8 }, (_, i) => ({ model: `m${i}`, effort: 'high' })) };
  expect(normalizeCanary(raw).targets).toHaveLength(CANARY_MAX_TARGETS); expect(normalizeSettings({ canary: raw }).canary.intervalHours).toBe(24);
});

it('applies the spread floor to tiny nonzero baseline deviations', () => {
  const points = driftPoints([9.99, 10, 10.01, 10.02, 9.98, 10.1].map((v) => day(v)), 'outputPerReply');
  expect(points[5]).toMatchObject({ baseline: 10, flagged: null });
  expect(points[5]?.z).toBeCloseTo(0.01);
});

it.each(['thinkingPerReply', 'outputPerReply', 'noThinkingRate', 'failureRate', 'meanTtftMs'] as const)('flags large shifts from zero for %s', (metric) => {
  const baseline = Array.from({ length: 5 }, () => ({ ...day(0), ttftCount: 30 }));
  const jump = { ...day(100), failed: 30, noThinking: 30, ttftSumMs: 30_000, ttftCount: 30 };
  expect(driftPoints([...baseline, jump], metric)[5]?.flagged).toBe('up');
});
it('does not flag one failure in thirty after a zero failure baseline', () => {
  const days = [...Array.from({ length: 5 }, () => day(0)), { ...day(0, 29), failed: 1 }];
  expect(driftPoints(days, 'failureRate')[5]?.flagged).toBeNull();
});

it.each([['up', 25], ['down', -25]] as const)('accumulates %s drift across qualified days and re-arms after a flag', (direction, change) => {
  const baseline = Array.from({ length: 5 }, () => day(100));
  const shifted = day(100 + change);
  const sparse = day(100 + change, 29);
  const points = driftPoints([...baseline, shifted, sparse, shifted, shifted, shifted], 'outputPerReply').slice(baseline.length);

  expect(points.map((point) => point.flagged)).toEqual([null, null, null, direction, null]);
  expect(points[1]?.z).toBeNull();
  expect(points[3]?.z).toBe(change / 10);
});

it('discards sequential evidence when changes reverse', () => {
  const baseline = Array.from({ length: 5 }, () => day(100));
  const fluctuations = [125, 125, 75, 75, 125, 125, 75, 75].map((value) => day(value));
  expect(driftPoints([...baseline, ...fluctuations], 'outputPerReply').every((point) => point.flagged === null)).toBe(true);
});

it('uses the 21-day lookback of qualified days for the baseline', () => {
  const older = Array.from({ length: 21 }, () => day(50));
  // 11 highs followed by 10 lows give median 200 over 21 days, but 100 over 14 days.
  const highs = Array.from({ length: 11 }, () => day(200));
  const lows = Array.from({ length: 10 }, () => day(100));
  const points = driftPoints([...older, ...highs, ...lows, day(50, 29), day(150)], 'outputPerReply');

  expect(points.at(-1)?.baseline).toBe(200);
});

it('does not flag stationary rare failures when the daily median is zero', () => {
  const days = Array.from({ length: 90 }, (_, index) => ({ ...day(0, 60), failed: index % 3 === 2 ? 1 : 0, observedAttempts: 30 }));
  expect(driftPoints(days, 'failureRate').every((point) => point.flagged === null)).toBe(true);
});

it('does not falsely flag when traffic volume and failure rate vary together on a non-zero median', () => {
  const days = Array.from({ length: 70 }, (_, index) => index % 7 === 6
    ? { ...day(0, 100), failed: 1_000, observedAttempts: 100_000 }
    : { ...day(0, 100), failed: 40, observedAttempts: 1_000 });
  expect(driftPoints(days, 'failureRate').slice(21).every((point) => point.flagged === null)).toBe(true);
});

it('flags a sustained 1-sigma rate shift on a 21-day baseline before the median absorbs it', () => {
  const baseline = Array.from({ length: 21 }, () => ({ ...day(0, 100), failed: 90, observedAttempts: 1_000 }));
  const shifted = Array.from({ length: 12 }, () => ({ ...day(0, 100), failed: 100, observedAttempts: 1_000 }));
  expect(driftPoints([...baseline, ...shifted], 'failureRate').slice(21).some((point) => point.flagged === 'up')).toBe(true);
});

it.each([
  ['noThinkingRate', 'noThinking', 'thinkingKnown'],
  ['failureRate', 'failed', 'observedAttempts'],
] as const)('accounts for sampling noise in %s even when the median rate is zero', (metric, numerator, denominator) => {
  const rateDay = (events: number, count: number): DriftDay => ({ ...day(0, count * 2), [numerator]: events, [denominator]: count });
  const history = [rateDay(0, 30), rateDay(0, 30), rateDay(0, 30), rateDay(2, 60), rateDay(1, 30)];
  const lowCount = driftPoints([...history, rateDay(2, 30)], metric).at(-1);
  const highCount = driftPoints([...history, rateDay(200, 3_000)], metric).at(-1);
  const pooledRate = 3 / 180;
  const samplingSpread = Math.sqrt(pooledRate * (1 - pooledRate) / 30);

  expect(lowCount).toMatchObject({ baseline: 0, value: 2 / 30, flagged: null });
  expect(lowCount?.z).toBeCloseTo((2 / 30) / samplingSpread);
  expect(highCount).toMatchObject({ baseline: 0, value: 2 / 30, flagged: 'up' });
  expect(highCount?.z).toBeCloseTo((2 / 30) / DRIFT_MIN_SPREAD[metric]);
});

it('keeps the relative spread floor when rate sampling noise is small', () => {
  const history = Array.from({ length: 5 }, () => ({ ...day(0, 1_000), noThinking: 500 }));
  const points = driftPoints([...history, { ...day(0, 1_000), noThinking: 550 }], 'noThinkingRate');

  expect(points.at(-1)?.z).toBeCloseTo((0.55 - 0.5) / (0.5 * DRIFT_MIN_SPREAD_FRACTION));
});
