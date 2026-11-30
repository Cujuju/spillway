import { createRoot, createSignal } from 'solid-js';
import { expect, it, vi } from 'vitest';
import { emptyCounts } from '@shared/activityCounts';
import type { ActivityBucket } from '@shared/types';

const at = (daysAgo: number, hour = 0, minute = 0) => new Date(2026, 2, 11 - daysAgo, hour, minute).getTime();
const row = (start: number, patch: Partial<ActivityBucket> = {}): ActivityBucket => ({
  ...emptyCounts(), start, wholeDay: false, provider: 'codex', authIndex: 'selected', model: 'gpt-6.2-sol',
  source: 'proxy', client: null, requests: 1, inputTokens: 100, outputTokens: 25, costUsd: 0.25, ...patch,
});
const rows = [
  row(at(0, 15)),
  row(at(6), { wholeDay: true, source: undefined, requests: 3, inputTokens: 400, costUsd: 0.75 }),
  row(at(0, 14)),
  row(at(0, 13), { authIndex: 'other' }),
  row(at(0, 13), { authIndex: null }),
  row(at(0, 13), { source: 'client-log' }),
  row(at(7, 23)),
  row(at(6, 10)),
];

vi.mock('../store', () => {
  const [now, setNow] = createSignal(at(0, 14));
  return { now, setNow, activityBuckets: () => rows, holdActivityDays: vi.fn(), subscribeActivityBuckets: vi.fn() };
});
const { holdActivityDays, setNow, subscribeActivityBuckets } = await import('../store');
const { createKeyConsumption, keyConsumptionSeries } = await import('./keyConsumption');

it('sums only the selected key’s proxy buckets into seven local days through the current hour', () => {
  const days = keyConsumptionSeries(rows, 'selected', at(0, 14));
  expect(days.map(({ start }) => start)).toEqual([at(6), at(5), at(4), at(3), at(2), at(1), at(0)]);
  expect(days.map(({ summary }) => summary.requests)).toEqual([4, 0, 0, 0, 0, 0, 1]);
  expect(days.map(({ summary }) => summary.totalTokens)).toEqual([550, 0, 0, 0, 0, 0, 125]);
  expect(days.map(({ summary }) => summary.costUsd)).toEqual([1, 0, 0, 0, 0, 0, 0.25]);
  expect(keyConsumptionSeries(rows, '', at(0, 14)).every(({ summary }) => summary.requests === 0)).toBe(true);
});

it('holds one bucket subscription while mounted and recomputes at the hour boundary', () => {
  const unsubscribe = vi.fn();
  vi.mocked(subscribeActivityBuckets).mockReturnValue(unsubscribe);
  createRoot((dispose) => {
    const days = createKeyConsumption(() => 'selected');
    try {
      expect(subscribeActivityBuckets).toHaveBeenCalledTimes(1);
      expect(holdActivityDays).toHaveBeenCalledWith(7);
      const before = days();
      setNow(at(0, 14, 1));
      expect(days()).toBe(before);
      setNow(at(0, 15));
      expect(days().at(-1)?.summary.requests).toBe(2);
      expect(unsubscribe).toHaveBeenCalledTimes(0);
    } finally {
      dispose();
    }
  });
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});
