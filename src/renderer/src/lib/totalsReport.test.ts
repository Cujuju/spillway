import { createRoot, createSignal } from 'solid-js';
import { afterEach, expect, it, vi } from 'vitest';
import type { ActivityDayTotal } from '@shared/types';
import { createTotalsReport } from './totalsReport';

afterEach(() => { vi.unstubAllGlobals(); });
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

it('is pending through every read, a failed one included', async () => {
  let reset!: () => void;
  const reads: { resolve: (rows: ActivityDayTotal[]) => void; reject: (err: Error) => void }[] = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('window', { api: {
    activityTotals: () => new Promise((resolve, reject) => { reads.push({ resolve, reject }); }),
    onActivity: () => () => {},
    onActivityReset: (run: () => void) => { reset = run; return () => {}; },
  } });
  const { totals, dispose } = createRoot((stop) => {
    const [active] = createSignal(true);
    return { totals: createTotalsReport(active), dispose: stop };
  });
  expect(totals.pending()).toBe(true);
  reads[0]!.resolve([]);
  await flush();
  expect([totals.pending(), totals.report()]).toEqual([false, []]);
  reset();
  expect(totals.pending()).toBe(true);
  reads[1]!.reject(new Error('gone'));
  await flush();
  expect([totals.pending(), totals.report()]).toEqual([false, []]);
  dispose();
});
