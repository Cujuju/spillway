import { describe, expect, it } from 'vitest';
import { createComputed, createRoot } from 'solid-js';
import { emptyCounts } from '@shared/activityCounts';
import type { ActivityBucket, ActivityBucketSnapshot } from '@shared/types';
import { alignPoolWindows } from './lib/poolAlignment';
import { summariesOf } from './lib/sessionValues.fixture';
import { api, cred, snap, store } from './store.fixture';

const { activityBuckets, forecastBuckets, holdActivityDays, history, now, sessionValues, setHistory, setNow, setSnapshot } = store;
const { createPoolModel, poolRemaining } = await import('./components/poolModel');

describe('forecast activity evidence', () => {
  it('keeps pool capacity and forecasts fixed when the Activity page widens or narrows', async () => {
    const bucket: ActivityBucket = {
      ...emptyCounts(), start: 0, wholeDay: false, provider: 'claude', authIndex: 'a', model: 'm', client: null,
      requests: 1, inputTokens: 1, outputTokens: 1, costUsd: 1, uncachedCostUsd: 1,
    };
    const forecast = [bucket];
    // b's window holds three times a's dollars.
    api.activityPlanWindows.mockResolvedValue(summariesOf([['a', '5h', 2], ['b', '5h', 6]]));
    const credentials = [cred('a', 20), cred('b', 80)];
    const view = () => alignPoolWindows(credentials, history(), [], false);
    for (const c of credentials) c.windows[0]!.durationMs = 5 * 3_600_000;
    const previousHistory = history();
    const previousNow = now();
    setHistory([
      { at: new Date(0).toISOString(), used: { a: { '5h': 0 }, b: { '5h': 0 } } },
      { at: new Date(3_600_000).toISOString(), used: { a: { '5h': 50 }, b: { '5h': 50 } } },
    ]);
    setNow(3_600_000);
    try {
      let expectedProjection: ReturnType<ReturnType<typeof createPoolModel>['projection']> | undefined;
      for (const days of [90, null, 31]) {
        const pageBuckets = [{ ...bucket, costUsd: days ?? 1000 }, { ...bucket, authIndex: 'b' }];
        api.activityBucketSnapshot.mockResolvedValueOnce({ held: pageBuckets, forecast, watermark: 1 });
        holdActivityDays(days);
        await Promise.resolve();
        await Promise.resolve();
        expect(api.activityBucketSnapshot).toHaveBeenLastCalledWith(days, true, true);
        expect(activityBuckets()).toEqual(pageBuckets);
        expect(forecastBuckets()).toEqual(forecast);
        createRoot((dispose) => {
          const model = createPoolModel(() => ({ provider: 'claude', credentials }), () => '5h', () => 'round-robin', view);
          expect(poolRemaining(credentials, '5h')).toBeCloseTo(35);
          expect(model.summary()!.remaining).toBeCloseTo(35);
          expectedProjection ??= model.projection();
          expect(model.projection()).toEqual(expectedProjection);
          dispose();
        });
      }
    } finally {
      api.activityPlanWindows.mockResolvedValue([]);
      setHistory(previousHistory);
      setNow(previousNow);
    }
  });

  it('applies both ranges together and ignores older responses after a range change', async () => {
    let resolveOld!: (value: ActivityBucketSnapshot) => void;
    let resolveNew!: (value: ActivityBucketSnapshot) => void;
    api.activityBucketSnapshot.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { resolveNew = resolve; }));
    holdActivityDays(90);
    holdActivityDays(null);
    const latest = { held: [{ start: 1 } as ActivityBucket], forecast: [{ start: 2 } as ActivityBucket], watermark: 2 };
    const observed: [ActivityBucket[], ActivityBucket[]][] = [];
    let dispose!: () => void;
    createRoot((stop) => { dispose = stop; createComputed(() => { observed.push([activityBuckets(), forecastBuckets()]); }); });
    try {
      resolveNew(latest);
      await Promise.resolve();
      expect(observed.slice(1)).toEqual([[latest.held, latest.forecast]]);
      resolveOld({ held: [], forecast: [], watermark: 1 });
      await Promise.resolve();
      expect(activityBuckets()).toEqual(latest.held);
      expect(forecastBuckets()).toEqual(latest.forecast);
      expect(observed).toHaveLength(2);
    } finally { dispose(); holdActivityDays(31); await Promise.resolve(); }
  });

  it('refreshes Plans estimates when the account set changes or history is cleared', async () => {
    const previousHistory = history();
    api.activityPlanWindows.mockClear().mockResolvedValue(summariesOf([['a', '5h', 2]]));
    try {
      setSnapshot(snap(cred('a', 10)));
      await Promise.resolve();
      expect(api.activityPlanWindows).toHaveBeenCalledTimes(1);
      await Promise.resolve();
      expect(sessionValues().size).toBe(1);
      setSnapshot(snap(cred('a', 20)));
      expect(api.activityPlanWindows).toHaveBeenCalledTimes(1);
      api.activityPlanWindows.mockResolvedValue([]);
      setHistory([{ at: new Date(0).toISOString(), used: { a: { '5h': 0 } } }]);
      setHistory([]);
      // Same-tick changes share one scan.
      await Promise.resolve();
      expect(api.activityPlanWindows).toHaveBeenCalledTimes(2);
      await Promise.resolve();
      await Promise.resolve();
      expect(sessionValues().size).toBe(0);
    } finally {
      api.activityPlanWindows.mockResolvedValue([]);
      setSnapshot(null);
      setHistory(previousHistory);
    }
  });
});