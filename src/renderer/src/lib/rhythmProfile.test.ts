import { describe, expect, it } from 'vitest';
import { emptyCounts } from '@shared/activityCounts';
import type { ActivityBucket } from '@shared/types';
import { FLAT_RHYTHM, localHourStart, RHYTHM_FLAT_SHARE, RHYTHM_LOOKBACK_DAYS, RHYTHM_MIN_DAYS, rhythmProfile, weightedHours } from './rhythmProfile';

const H = 3_600_000;
const DAY = 24 * H;
const NOW = Date.parse('2026-10-25T23:00:00Z');
const utc = () => 0;
const bucket = (start: number, costUsd = 1, patch: Partial<ActivityBucket> = {}): ActivityBucket => ({
  ...emptyCounts(), start, costUsd, wholeDay: false, provider: 'claude', authIndex: 'a', model: 'model', client: null,
  requests: 1, inputTokens: 1, uncachedCostUsd: costUsd, ...patch,
  latencyCount: 0, latencySumMs: 0, ttftCount: 0, ttftSumMs: 0,
});
const evidence = (days = RHYTHM_MIN_DAYS) => Array.from({ length: days }, (_, d) => bucket(NOW - 13 * H - d * DAY));

describe('rhythmProfile', () => {
  it('normalizes provider tokens to mean one and floors quiet hours with a flat blend', () => {
    const profile = rhythmProfile([...evidence(), bucket(NOW, 1e9, { provider: 'codex' })], 'claude', NOW, utc);
    expect(profile.reduce((a, b) => a + b, 0) / 24).toBeCloseTo(1);
    expect(profile[10]).toBeCloseTo(24 * (1 - RHYTHM_FLAT_SHARE) + RHYTHM_FLAT_SHARE);
    expect(profile.filter((_, h) => h !== 10).every((n) => n === RHYTHM_FLAT_SHARE)).toBe(true);
  });
  it('requires distinct local days, not bucket count', () => {
    const short = evidence(RHYTHM_MIN_DAYS - 1);
    expect(rhythmProfile([...short, ...short], 'claude', NOW, utc)).toEqual(FLAT_RHYTHM);
  });
  it('skips whole-day totals, including when counting evidence days', () => {
    const short = evidence(RHYTHM_MIN_DAYS - 1);
    const daily = bucket(NOW - 10 * DAY, 1e9, { wholeDay: true });
    expect(rhythmProfile([...short, daily], 'claude', NOW, utc)).toEqual(FLAT_RHYTHM);
    expect(rhythmProfile([...evidence(), daily], 'claude', NOW, utc)).toEqual(rhythmProfile(evidence(), 'claude', NOW, utc));
  });
  it('keeps exactly the latest 21 local calendar days and excludes future data', () => {
    const oldest = bucket(NOW - 20 * DAY - 23 * H, 2);
    const outside = bucket(oldest.start - 1, 1e9);
    const future = bucket(NOW + H, 1e9);
    const expected = rhythmProfile([...evidence(), oldest], 'claude', NOW, utc);
    expect(RHYTHM_LOOKBACK_DAYS).toBe(21);
    expect(expected[0]).toBeGreaterThan(RHYTHM_FLAT_SHARE);
    expect(rhythmProfile([...evidence(), oldest, outside, future], 'claude', NOW, utc)).toEqual(expected);
  });
  it('uses the injected local timezone for hour and calendar-day grouping', () => {
    const profile = rhythmProfile(evidence(), 'claude', NOW, () => 7 * 60);
    expect(profile[3]).toBeGreaterThan(1);
    expect(profile[10]).toBe(RHYTHM_FLAT_SHARE);
  });
  it('falls back to all token fields when any bucket has unpriced requests or total cost is zero', () => {
    const morning = evidence().map((b) => ({ ...b, requests: 1000, unpricedRequests: 1000, costUsd: 0,
      inputTokens: 1000, outputTokens: 2000, cachedTokens: 3000, cacheWriteTokens: 4000 }));
    const eveningTokens = 10000;
    const evening = bucket(NOW - 3 * H, 0.001, { inputTokens: eveningTokens });
    const tokens = RHYTHM_MIN_DAYS * 10000;
    const expected = RHYTHM_FLAT_SHARE + (1 - RHYTHM_FLAT_SHARE) * 24 * tokens / (tokens + eveningTokens);
    const unpriced = rhythmProfile([...morning, evening], 'claude', NOW, utc);
    expect(unpriced[10]).toBeCloseTo(expected);
    expect(unpriced[10]).toBeGreaterThan(unpriced[20]!);

    const allZeroCost = rhythmProfile(
      [...morning.map((b) => ({ ...b, unpricedRequests: 0 })), { ...evening, costUsd: 0 }],
      'claude', NOW, utc,
    );
    expect(allZeroCost[10]).toBeCloseTo(expected);
  });
  it('counts cache reads once for providers whose input includes them (#420)', () => {
    const unpriced = { requests: 1, unpricedRequests: 1, costUsd: 0, provider: 'codex' };
    const morning = evidence().map((b) => ({ ...b, ...unpriced, inputTokens: 1000, cachedTokens: 900 }));
    const evening = evidence().map((b) => ({ ...b, ...unpriced, start: b.start + 10 * H, inputTokens: 1000 }));
    const profile = rhythmProfile([...morning, ...evening], 'codex', NOW, utc);
    expect(profile[10]).toBeCloseTo(profile[20]!);
  });
  it('weights by cost when zero-cost and positive-cost buckets are all priced', () => {
    const morning = evidence().map((b) => ({ ...b, requests: 1000, unpricedRequests: 0, costUsd: 0,
      inputTokens: 1000, outputTokens: 2000, cachedTokens: 3000, cacheWriteTokens: 4000 }));
    const evening = bucket(NOW - 3 * H, 0.001, { inputTokens: 1 });
    const profile = rhythmProfile([...morning, evening], 'claude', NOW, utc);
    expect(profile[10]).toBe(RHYTHM_FLAT_SHARE);
    expect(profile[20]).toBeCloseTo(RHYTHM_FLAT_SHARE + (1 - RHYTHM_FLAT_SHARE) * 24);
  });
  it('counts only days with positive token evidence', () => {
    const tokenDays = evidence().map((b, i) => ({ ...b, inputTokens: i ? 0 : 1 }));
    expect(rhythmProfile(tokenDays, 'claude', NOW, utc)).toEqual(FLAT_RHYTHM);
  });
  it('falls back to flat without token evidence', () => {
    expect(rhythmProfile([], 'claude', NOW, utc)).toEqual(FLAT_RHYTHM);
    expect(rhythmProfile(evidence().map((b) => ({ ...b, inputTokens: 0 })), 'claude', NOW, utc)).toEqual(FLAT_RHYTHM);
  });
});

describe('weightedHours', () => {
  it('integrates partial local hours and preserves the daily total', () => {
    const profile = Array<number>(24).fill(0.1);
    profile[10] = 21.7;
    const midnight = NOW - 23 * H;
    expect(weightedHours(midnight + 9.5 * H, midnight + 10.5 * H, profile, utc)).toBeCloseTo(10.9);
    expect(weightedHours(midnight, midnight + DAY, profile, utc)).toBeCloseTo(24);
    expect(weightedHours(NOW, NOW + 123456, FLAT_RHYTHM, utc)).toBe(123456 / H);
  });
  it('uses timezone offsets on both sides of a DST transition', () => {
    const transition = Date.parse('2026-11-01T09:00:00Z');
    const offset = (t: number) => t < transition ? 420 : 480;
    const profile = Array<number>(24).fill(1);
    profile[1] = 3;
    expect(weightedHours(transition - H, transition + H, profile, offset)).toBe(6);
  });
  it('floors localHourStart in half-hour timezone offsets without crossing back over local midnight', () => {
    const ist = () => -330; // UTC+05:30
    // 00:15 local in UTC+05:30 floors to 00:00 local (18:30Z), not 18:00Z on the previous local day.
    expect(localHourStart(Date.parse('2026-10-25T18:45:00Z'), ist)).toBe(Date.parse('2026-10-25T18:30:00Z'));
  });
});
