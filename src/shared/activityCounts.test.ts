import { describe, expect, it } from 'vitest';
import { addCounts, addEvent, emptyCounts, localDay, localNoon, scaleDetailCosts, withCountsFilled } from './activityCounts';
import type { ActivityCounts, ActivityEvent } from './types';
import { parseOutputTiming } from './outputTiming';

const event = (patch: Partial<ActivityEvent>): ActivityEvent => ({
  at: '2026-10-26T12:00:00Z', requestId: 'r', selectionId: null, upstreamId: null, source: 'proxy', provider: 'claude', model: 'claude-opus-5-5', authIndex: 'a',
  stream: true, failed: false, statusCode: null, error: null, latencyMs: 1, ttftMs: null,
  inputTokens: 1_000_000, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, sessionId: null, movedFrom: null, userAgent: null, client: null, ...patch,
});

describe('activity counts', () => {
  it('prices a local day at local noon', () => {
    const day = '2026-10-26';
    const noon = localNoon(day);
    expect(localDay(noon)).toBe(day);
    expect(new Date(noon).getHours()).toBe(12);
  });
  it.each(['account-a', null])('sums metadata-bearing rows without changing their identities (%s)', (authIndex) => {
    const metadata = { provider: 'claude', authIndex, model: 'claude-opus-5-5', day: '2026-10-26', source: 'proxy' };
    const row = { ...metadata, ...emptyCounts() };
    const counts = { ...metadata, ...emptyCounts(), requests: 2, costUsd: 3 };
    addCounts(row, counts);
    addCounts(row, counts);
    expect(row).toEqual({ ...metadata, ...emptyCounts(), requests: 4, costUsd: 6 });
    const total = emptyCounts();
    addCounts(total, counts);
    expect(total).toEqual({ ...emptyCounts(), requests: 2, costUsd: 3 });
  });
  it('sums every counter, taking one an older row lacks as zero', () => {
    const keys = Object.keys(emptyCounts());
    const counts = (scale: number) => Object.fromEntries(keys.map((k, i) => [k, (i + 1) * scale])) as unknown as ActivityCounts;
    const row = counts(1);
    addCounts(row, counts(100));
    expect(row).toEqual(counts(101));
    addCounts(row, {} as ActivityCounts);
    expect(row).toEqual(counts(101));
  });
  it('sums cost for priced models and counts the rest as unpriced', () => {
    const row = emptyCounts();
    addEvent(row, event({}));
    addEvent(row, event({ model: 'mystery' }));
    expect(row).toMatchObject({ requests: 2, unpricedRequests: 1 });
    expect(row.costUsd).toBeCloseTo(4);
  });
  it('keeps thinking, tier and failed shares with their denominators', () => {
    const row = emptyCounts();
    addEvent(row, event({ outputTokens: 100, thinkingTokens: 40, tier: 'fast' }));
    addEvent(row, event({ outputTokens: 50, thinkingTokens: null, failed: true }));
    addEvent(row, event({ outputTokens: 10, thinkingTokens: 0, tier: 'flex' }));
    expect(row).toMatchObject({ detailRequests: 3, thinkingTokens: 40, thinkingOutputTokens: 110, fastRequests: 1, flexRequests: 1 });
    expect(row.detailCostUsd).toBeCloseTo(row.costUsd);
    expect(row.failedCostUsd).toBeGreaterThan(0);
    expect(row.fastCostUsd + row.flexCostUsd + row.failedCostUsd).toBeLessThanOrEqual(row.detailCostUsd);
  });
  it('scales detail costs with a recorded cost', () => {
    const row = emptyCounts();
    addEvent(row, event({ failed: true }));
    scaleDetailCosts(row, row.costUsd / 2);
    expect(row.detailCostUsd).toBeCloseTo(row.costUsd / 2);
    expect(row.failedCostUsd).toBeCloseTo(row.costUsd / 2);
  });
  it('prices rows saved before cost was recorded', () => {
    const row = withCountsFilled({ provider: 'claude', model: 'claude-opus-5-5', requests: 3, failed: 0, inputTokens: 1_000_000, outputTokens: 0, cachedTokens: 0 }, '2026-10-26T12:00:00Z');
    expect(row.cacheWriteTokens).toBe(0);
    expect(row.costUsd).toBeCloseTo(4);
    expect(withCountsFilled({ provider: 'x', model: 'y', requests: 3 }, '2026-10-26T12:00:00Z').unpricedRequests).toBe(3);
  });

  it('prices effective models and counts only proxy-measured timings, preserving sums through merges', () => {
    const c = emptyCounts();
    addEvent(c, event({ model: 'coding', effectiveModel: 'claude-opus-5-5', latencyMs: 100, ttftMs: 20 }));
    addEvent(c, event({ model: 'coding', effectiveModel: 'claude-opus-5-5', latencyMs: 900, ttftMs: null }));
    addEvent(c, event({ source: 'client-log', latencyMs: 500, ttftMs: 100 }));
    addEvent(c, event({ latencyMs: null, ttftMs: null }));
    addEvent(c, event({ failed: true, latencyMs: 5, ttftMs: 2 }));
    expect(c).toMatchObject({ requests: 5, failed: 1, latencyCount: 2, latencySumMs: 1000, ttftCount: 1, ttftSumMs: 20, unpricedRequests: 0 });
    expect(c.costUsd).toBeCloseTo(20);
    const merged = emptyCounts();
    addCounts(merged, c);
    expect(merged).toEqual(c);
    expect(withCountsFilled({ provider: 'x', model: 'y', requests: 9 }, '2026-10-26T12:00:00Z')).toMatchObject({ latencyCount: 0, latencySumMs: 0 });
  });

  it('merges decode samples and preserves the timings already accounted for', () => {
    const row = emptyCounts();
    const legacy = event({ outputTokens: 25, latencyMs: 900, ttftMs: 500 });
    const outputTiming = parseOutputTiming({ version: 1, status: 'measured', first_output_ms: 500, last_output_ms: 750,
      interval_token_basis: 'cumulative_usage_delta', interval_tokens: 20 });
    const measured = { ...legacy, outputTiming };
    addEvent(row, measured);
    expect(row).toMatchObject({ decodeCount: 0, decodeMs: 0, decodeTokens: 0, measuredDecodeCount: 1, measuredDecodeMs: 250, measuredDecodeTokens: 20 });
    addEvent(row, legacy);
    addEvent(row, { ...legacy, latencyMs: 500 });
    addEvent(row, { ...legacy, decodeCount: 0, decodeMs: 0, decodeTokens: 0 });
    addEvent(row, { ...measured, measuredDecodeCount: 0, measuredDecodeMs: 0, measuredDecodeTokens: 0 });
    const retained = emptyCounts();
    addEvent(retained, { ...event({ outputTokens: 100 }), decodeCount: 1, decodeMs: 1_600, decodeTokens: 75 });
    addEvent(retained, { ...event({ outputTokens: 100 }), measuredDecodeCount: 1, measuredDecodeMs: 300, measuredDecodeTokens: 35 });
    addCounts(row, retained);
    expect(row).toMatchObject({ requests: 7, decodeCount: 2, decodeMs: 2_000, decodeTokens: 100,
      measuredDecodeCount: 2, measuredDecodeMs: 550, measuredDecodeTokens: 55 });
    expect(withCountsFilled({ provider: 'x', model: 'y' }, measured.at))
      .toMatchObject({ decodeCount: 0, decodeMs: 0, decodeTokens: 0, measuredDecodeCount: 0, measuredDecodeMs: 0, measuredDecodeTokens: 0 });
  });
});
