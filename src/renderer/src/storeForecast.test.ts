import { describe, expect, it, vi } from 'vitest';
import {  } from 'solid-js';
import { emptyCounts } from '@shared/activityCounts';
import type { ActivityBucket, ActivityBucketSnapshot, Credential } from '@shared/types';
import { api, cred, mockActivityEvents, store } from './store.fixture';

const { activityBuckets, activityBucketStatus, forecastBuckets, history, initStore, liveActivityVersion, now, setHistory, setNow, setPage, settings, snapshot, subscribeActivityBuckets } = store;
const { poolRemaining } = await import('./components/poolModel');

const MID_HOUR = new Date(2026, 10, 25, 14, 30);
const bucketSnapshot = (start: number, watermark = start): ActivityBucketSnapshot => ({ held: [{ start } as ActivityBucket], forecast: [{ start } as ActivityBucket], watermark });
const liveBucket = (requests: number): ActivityBucket => ({ ...emptyCounts(), start: new Date().setMinutes(0, 0, 0), wholeDay: false, provider: 'claude', authIndex: 'a', model: 'm', client: null, requests });

describe('forecast activity evidence', () => {
  it('replays newer deltas over a snapshot, excludes old buckets and invalidates pre-reset reads', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-25T14:00:00Z'));
    const { delta, reset } = mockActivityEvents();
    const replies: ((value: ActivityBucketSnapshot) => void)[] = [];
    const stop = subscribeActivityBuckets();
    try {
      await initStore();
      api.activityBucketSnapshot.mockImplementation(() => new Promise((resolve) => { replies.push(resolve); }));
      reset();
      reset();
      delta({ watermark: 12, buckets: [liveBucket(12)] });
      delta({ watermark: 13, buckets: [{ ...liveBucket(13), start: 0 }] });
      const forecast = [liveBucket(10)];
      replies[1]!({ watermark: 11, held: [liveBucket(11)], forecast });
      await Promise.resolve();
      expect(activityBuckets()).toEqual([liveBucket(12)]);
      expect(forecastBuckets()).toBe(forecast);

      delta({ watermark: 12, buckets: [liveBucket(99)] });
      replies[0]!({ watermark: 10, held: forecast, forecast });
      await Promise.resolve();
      expect(activityBuckets()).toEqual([liveBucket(12)]);
      delta({ watermark: 14, buckets: [liveBucket(14)] });
      expect(activityBuckets()).toEqual([liveBucket(14)]);
    } finally {
      stop();
      api.activityBucketSnapshot.mockReset().mockResolvedValue({ held: [], forecast: [], watermark: 0 });
      vi.clearAllTimers(); vi.useRealTimers();
    }
  });

  it('merges live deltas for subscribers, defers resets with zero subscribers, and resyncs once on subscribe or reveal', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(MID_HOUR);
    const { live, delta, reset, show, onActivityBuckets } = mockActivityEvents();
    const forecast = [liveBucket(1)];
    api.activityBucketSnapshot.mockResolvedValueOnce({ watermark: 1, held: [], forecast });
    try {
      await initStore();
      expect(api.activityBucketSnapshot).toHaveBeenLastCalledWith(31, false, true);
      expect(onActivityBuckets).not.toHaveBeenCalled();
      api.activityBucketSnapshot.mockClear();
      const version = liveActivityVersion();
      live();
      delta({ watermark: 2, buckets: [liveBucket(2)] });
      expect(liveActivityVersion()).toBe(version + 1);
      // Resets with zero subscribers (e.g. visible Dashboard) bump liveActivityVersion without fetching held snapshots.
      reset();
      expect(liveActivityVersion()).toBe(version + 2);
      expect(api.activityBucketSnapshot).not.toHaveBeenCalled();

      // Switching away and back to dashboard refreshes forecast-only when forecast is dirty.
      api.activityBucketSnapshot.mockResolvedValueOnce({ watermark: 2, held: [], forecast });
      setPage('settings');
      live();
      expect(liveActivityVersion()).toBe(version + 2);
      setPage('activity');
      live();
      expect(liveActivityVersion()).toBe(version + 3);
      setPage('dashboard');
      await Promise.resolve();
      expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(1);
      expect(api.activityBucketSnapshot).toHaveBeenLastCalledWith(31, false, true);

      // Subscribing fetches held buckets once; ref-counting holds across multiple subscribers.
      api.activityBucketSnapshot.mockResolvedValueOnce({ watermark: 2, held: [liveBucket(2)], forecast: [] });
      const stopFirst = subscribeActivityBuckets(), stopSecond = subscribeActivityBuckets();
      try {
        expect(onActivityBuckets).toHaveBeenLastCalledWith(expect.any(Function));
        await Promise.resolve();
        await Promise.resolve();
        expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(2);
        expect(api.activityBucketSnapshot).toHaveBeenLastCalledWith(31, true, false);
        stopFirst();
        delta({ watermark: 3, buckets: [liveBucket(3)] });
        expect(activityBuckets()).toEqual([liveBucket(3)]);
        show(false);
        delta({ watermark: 4, buckets: [liveBucket(4)] });
        expect(activityBuckets()).toEqual([liveBucket(3)]);
        expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(2);

        api.activityBucketSnapshot.mockResolvedValueOnce({ watermark: 4, held: [liveBucket(4)], forecast: [] });
        show(true);
        await Promise.resolve();
        expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(3);
        expect(activityBuckets()).toEqual([liveBucket(4)]);
        expect(forecastBuckets()).toBe(forecast);
      } finally { stopSecond(); }
      expect(onActivityBuckets).toHaveBeenLastCalledWith(expect.any(Function), 'notify');
      delta({ watermark: 5, buckets: [liveBucket(5)] });
      expect(onActivityBuckets.mock.results.at(-1)?.value).toHaveBeenCalledOnce();
      expect(activityBuckets()).toEqual([liveBucket(4)]);
      expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(3);

      let finishForecast!: (value: ActivityBucketSnapshot) => void;
      api.activityBucketSnapshot.mockReturnValueOnce(new Promise((resolve) => { finishForecast = resolve; }))
        .mockResolvedValueOnce({ watermark: 5, held: [liveBucket(5)], forecast });
      reset();
      setPage('settings');
      setPage('dashboard');
      expect(api.activityBucketSnapshot).toHaveBeenLastCalledWith(31, false, true);
      const resume = subscribeActivityBuckets();
      try {
        expect(activityBucketStatus()).toBe('loading');
        finishForecast({ watermark: 5, held: [], forecast });
        await Promise.resolve();
        await Promise.resolve();
        expect(api.activityBucketSnapshot).toHaveBeenLastCalledWith(31, true, false);
        expect(activityBuckets()).toEqual([liveBucket(5)]);
        expect(activityBucketStatus()).toBe('ready');
      } finally { resume(); }
    } finally {
      api.activityBucketSnapshot.mockReset().mockResolvedValue({ held: [], forecast: [], watermark: 0 });
      vi.clearAllTimers(); vi.useRealTimers();
    }
  });

  it('recovers from pending-delta overflow and rejected snapshots without merging into stale baselines', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(MID_HOUR);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { delta, reset } = mockActivityEvents();
    const stop = subscribeActivityBuckets();
    try {
      await initStore();
      await Promise.resolve();
      api.activityBucketSnapshot.mockClear();

      // Overflowing pending deltas (>256) during a slow load triggers one clean resync.
      let resolveSlow!: (value: ActivityBucketSnapshot) => void;
      api.activityBucketSnapshot
        .mockReturnValueOnce(new Promise((resolve) => { resolveSlow = resolve; }))
        .mockResolvedValueOnce({ watermark: 300, held: [liveBucket(300)], forecast: [] });
      reset();
      expect(activityBucketStatus()).toBe('loading');
      for (let i = 1; i <= 260; i++) delta({ watermark: i, buckets: [liveBucket(i)] });
      resolveSlow({ watermark: 0, held: [liveBucket(0)], forecast: [] });
      await Promise.resolve();
      await Promise.resolve();
      expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(2);
      expect(activityBuckets()).toEqual([liveBucket(300)]);
      expect(activityBucketStatus()).toBe('ready');

      // A rejected snapshot keeps the baseline dirty, ignores intervening deltas, and recovers on backoff retry.
      api.activityBucketSnapshot.mockClear()
        .mockRejectedValueOnce(new Error('reader busy'))
        .mockResolvedValueOnce({ watermark: 310, held: [liveBucket(310)], forecast: [] });
      reset();
      await Promise.resolve();
      await Promise.resolve();
      expect(err).toHaveBeenCalledTimes(1);
      expect(activityBucketStatus()).toBe('unavailable');
      delta({ watermark: 305, buckets: [liveBucket(305)] });
      expect(activityBuckets()).toEqual([liveBucket(300)]);
      await vi.advanceTimersByTimeAsync(2_000);
      await Promise.resolve();
      expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(2);
      expect(activityBuckets()).toEqual([liveBucket(310)]);
      expect(activityBucketStatus()).toBe('ready');
    } finally {
      stop();
      err.mockRestore();
      api.activityBucketSnapshot.mockReset().mockResolvedValue({ held: [], forecast: [], watermark: 0 });
      vi.clearAllTimers(); vi.useRealTimers();
    }
  });

  it('distinguishes null plans from empty-tier plans in the shared poolShares cache', () => {
    const previousHistory = history();
    const withWeekly = (id: string, used5h: number, used7d: number, plan: Credential['plan']): Credential => ({
      ...cred(id, used5h),
      plan,
      windows: [
        { key: '5h', label: '5h', usedPercent: used5h, resetsAt: null, durationMs: 5 * 3_600_000, status: null, scoped: false, resetCadence: null },
        { key: '7d', label: '7d', usedPercent: used7d, resetsAt: null, durationMs: 168 * 3_600_000, status: null, scoped: false, resetCadence: null },
      ],
    });
    setHistory([
      { at: new Date(0).toISOString(), used: { a: { '5h': 0, '7d': 0 }, b: { '5h': 0, '7d': 0 } } },
      { at: new Date(3_600_000).toISOString(), used: { a: { '5h': 20, '7d': 10 }, b: { '5h': 40, '7d': 10 } } },
    ]);
    try {
      const a = withWeekly('a', 0, 0, { tier: '', label: 'Custom', multiplier: null });
      const b = withWeekly('b', 0, 0, { tier: 'pro', label: 'Pro', multiplier: 1 });
      const cNull = withWeekly('c', 0, 100, null);
      const cEmptyTier = withWeekly('c', 0, 100, { tier: '', label: 'Custom', multiplier: null });
      // cNull borrows the mean ratio (3) across a (2) and b (4); cEmptyTier borrows same-tier a's ratio (2).
      expect(poolRemaining([a, b, cNull], '7d')).toBeCloseTo(600 / 9);
      expect(poolRemaining([a, b, cEmptyTier], '7d')).toBeCloseTo(600 / 8);
    } finally {
      setHistory(previousHistory);
    }
  });

  it('refreshes forecast evidence on hidden startup, rollover, repricing, and defers hidden resets until reveal', async () => {
    vi.useFakeTimers();
    const endOfHour = new Date(2026, 10, 25, 14, 59, 57);
    vi.setSystemTime(endOfHour);
    const { live, show, reset, price } = mockActivityEvents();
    show(false);
    const previousNow = now();
    const startup = bucketSnapshot(1);
    const rollover = bucketSnapshot(2);
    const afterPrice = bucketSnapshot(3);
    const afterReveal = bucketSnapshot(4);
    let resolveRollover!: (value: ActivityBucketSnapshot) => void;
    api.activityBucketSnapshot.mockClear()
      .mockResolvedValueOnce(startup)
      .mockReturnValueOnce(new Promise((resolve) => { resolveRollover = resolve; }))
      .mockResolvedValueOnce(afterReveal).mockResolvedValueOnce(afterPrice);
    try {
      await initStore();
      expect(forecastBuckets()).toBe(startup.forecast);
      live();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(2);
      expect(forecastBuckets()).toBe(startup.forecast);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(2);
      // A hidden reset arriving mid-flight does not trigger IPC while hidden, and survives rollover resolution.
      reset();
      expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(2);
      resolveRollover(rollover);
      await Promise.resolve();
      expect(forecastBuckets()).toBe(rollover.forecast);
      // Reveal picks up the deferred mid-flight reset even with zero bucket subscribers.
      show(true);
      await Promise.resolve();
      expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(3);
      expect(forecastBuckets()).toBe(afterReveal.forecast);
      // Hidden reset after load also defers, while price catalog refresh still updates tray forecasts while hidden.
      show(false);
      reset();
      expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(3);
      price();
      await Promise.resolve();
      expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(4);
      expect(forecastBuckets()).toBe(afterPrice.forecast);
    } finally {
      setNow(previousNow);
      api.activityBucketSnapshot.mockReset().mockResolvedValue({ held: [], forecast: [], watermark: 0 });
      vi.clearAllTimers(); vi.useRealTimers();
    }
  });
});
