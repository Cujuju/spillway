import { describe, expect, it } from 'vitest';
import { emptyCounts } from '@shared/activityCounts';
import type { ActivityBucket } from '@shared/types';
import { bucketStarts, rangeSpan, type BucketUnit } from './activityRange';
import { byAccount, byModel, byModelEffort, series, seriesByUnit, summarize, timingMean } from './activityStats';

// Local-clock times so bucket edges don't depend on the test machine's zone.
const NOW = new Date(2026, 9, 26, 14, 30).getTime();
const at = (daysAgo: number, hour: number) => new Date(2026, 9, 26 - daysAgo, hour).getTime();
const row = (start: number, patch: Partial<ActivityBucket> = {}): ActivityBucket => ({
  ...emptyCounts(), start, wholeDay: false, provider: 'claude', authIndex: 'a', model: 'claude-opus-5-5', client: null, requests: 1, ...patch,
});

describe('series / summarize', () => {
  it('shares a resolution within a snapshot and regroups fresh buckets', () => {
    const span = { from: at(0, 10), to: NOW };
    const points = seriesByUnit([row(NOW)], span);
    expect(points('day')).toBe(points('day'));
    expect(points('hour')).toHaveLength(5);
    expect(points('day')[0]!.summary.requests).toBe(1);
    expect(seriesByUnit([], span)('day')[0]!.summary.requests).toBe(0);
  });

  // series() bins by start regardless of unit; week and month exercise the irregular rollovers.
  it.each<BucketUnit>(['day', 'week', 'month'])('matches every %s boundary, including week and month rollovers', (unit) => {
    const end = new Date(2027, 1, 2, 14).getTime();
    const starts = bucketStarts({ from: new Date(2026, 11, 28).getTime(), to: end }, unit);
    const rows = starts.flatMap((start) => [row(start), row(start + 1)]);
    const points = series(rows.reverse(), starts, end);
    expect(points.map((p) => p.summary.requests)).toEqual(starts.map((start) => start === end ? 1 : 2));
    expect(points.map((p) => p.start)).toEqual(starts);
  });
  it('accepts empty bucket lists and excludes future rows', () => {
    expect(series([row(NOW)], [], NOW)).toEqual([]);
    expect(series([row(NOW + 1)], [at(0, 14)], NOW)[0]!.summary.requests).toBe(0);
  });
  it('puts each row in its bucket and drops rows before the range', () => {
    const starts = bucketStarts(rangeSpan('24h', NOW, { from: '', to: '' }, null), 'hour');
    const points = series([row(at(0, 13)), row(at(0, 13)), row(at(0, 14)), row(at(3, 9))], starts, NOW);
    expect(points.at(-2)!.summary.requests).toBe(2);
    expect(points.at(-1)!.summary.requests).toBe(1);
    expect(points.reduce((n, p) => n + p.summary.requests, 0)).toBe(3);
  });
  it('rates cache hits over all prompt tokens, by each provider\'s rules', () => {
    const s = summarize([
      row(NOW, { inputTokens: 10, cachedTokens: 80, cacheWriteTokens: 10 }),
      row(NOW, { provider: 'codex', model: 'gpt-6.1-sol', inputTokens: 100, cachedTokens: 50 }),
    ]);
    expect(s.promptTokens).toBe(200);
    expect(s.cacheHitRate).toBeCloseTo(130 / 200);
  });
  it('counts uncached input the same way for every provider (#420)', () => {
    const s = summarize([
      row(NOW, { inputTokens: 10, cachedTokens: 80, cacheWriteTokens: 10 }),
      row(NOW, { provider: 'codex', model: 'gpt-6.1-sol', inputTokens: 100, cachedTokens: 50, cacheWriteTokens: 20 }),
      row(NOW, { provider: 'antigravity', model: 'gemini-3-flash', inputTokens: 40, cachedTokens: 30 }),
    ]);
    expect(s.uncachedInputTokens).toBe(10 + 30 + 10);
    expect(s.uncachedInputTokens + s.cachedTokens + s.cacheWriteTokens).toBe(s.promptTokens);
    expect('inputTokens' in s).toBe(false);
  });
});

describe('byModel', () => {
  it('groups by provider and model, costliest first', () => {
    const models = byModel([row(NOW, { model: 'a', costUsd: 1 }), row(NOW, { model: 'b', costUsd: 3 }), row(NOW, { model: 'a', costUsd: 1 })]);
    expect(models.map((m) => [m.model, m.summary.requests])).toEqual([['b', 1], ['a', 2]]);
  });
});

it('compares observed effort without turning unknowns into defaults or averaging averages', () => {
  const rows = byModelEffort([
    row(NOW, { model: 'alias', effectiveModel: 'model', reasoningEffort: 'high', requests: 1, latencyCount: 1, latencySumMs: 100 }),
    row(NOW, { model: 'other-alias', effectiveModel: 'model', reasoningEffort: 'high', requests: 9, latencyCount: 9, latencySumMs: 8100 }),
    row(NOW, { model: 'alias', effectiveModel: 'model', reasoningEffort: 'low' }),
    row(NOW, { model: 'alias' }),
  ]);
  expect(rows).toHaveLength(3);
  const high = rows.find((r) => r.effort === 'high')!;
  expect(high.summary.requests).toBe(10);
  expect(timingMean(high.summary.latencySumMs, high.summary.latencyCount)).toBe(820);
  expect(timingMean(0, 0)).toBeNull();
  expect(rows.find((r) => r.effort === null)).toMatchObject({ effectiveKnown: false, model: 'alias' });
});

describe('byAccount', () => {
  it('groups by account across models, costliest first, keeping requests without one', () => {
    const accounts = byAccount([
      row(NOW, { authIndex: 'a', model: 'x', costUsd: 1 }), row(NOW, { authIndex: 'b', costUsd: 5 }),
      row(NOW, { authIndex: 'a', model: 'y', costUsd: 1 }), row(NOW, { authIndex: null, costUsd: 0.5 }),
    ]);
    expect(accounts.map((a) => [a.authIndex, a.summary.requests])).toEqual([['b', 1], ['a', 2], [null, 1]]);
  });
});
