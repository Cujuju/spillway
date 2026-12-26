import { createRoot, createSignal } from 'solid-js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ActivityScope } from '@shared/activityScope';
import type { DriftReport } from '@shared/drift';

const [version, setVersion] = createSignal(0);
vi.mock('../store', () => ({ liveActivityVersion: () => version() }));
const { createDriftReport } = await import('./driftReport');
const { REPORT_REFRESH_MS } = await import('./reportRefresh');

const SCOPE: ActivityScope = { accounts: null, clients: null, source: 'all', efforts: null };
const REPORT = { series: [] } as unknown as DriftReport;
const driftQuery = vi.fn<() => Promise<DriftReport>>();
let resets: (() => void)[];
/** The store hears a reset before the page does. */
const reset = () => { setVersion((v) => v + 1); for (const run of resets) run(); };
const flush = async () => { await vi.advanceTimersByTimeAsync(0); };

beforeEach(() => {
  vi.useFakeTimers();
  resets = [];
  driftQuery.mockReset().mockResolvedValue(REPORT);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
  vi.stubGlobal('window', { api: { driftQuery, onActivityReset: (run: () => void) => { resets.push(run); return () => {}; } } });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function setup() {
  return createRoot((dispose) => {
    const [active, setActive] = createSignal(true);
    const [days, setDays] = createSignal({ from: '2026-01-01', to: '2026-01-30' });
    return { drift: createDriftReport(active, () => SCOPE, days), setActive, setDays, dispose };
  });
}

it('has no outcome for a range that failed, but keeps the last report to show beside the error', async () => {
  const t = setup();
  await flush();
  expect(t.drift.outcome()).toBe(REPORT);
  driftQuery.mockRejectedValueOnce(new Error('gone'));
  t.setDays({ from: '2026-01-10', to: '2026-01-30' });
  await flush();
  expect([t.drift.outcome(), t.drift.report(), t.drift.error()]).toEqual([null, REPORT, 'gone']);
  t.dispose();
});

it('reads again at once on a reset while active, and only once', async () => {
  const t = setup();
  await flush();
  reset();
  expect([driftQuery.mock.calls.length, t.drift.pending()]).toEqual([2, true]);
  await vi.advanceTimersByTimeAsync(REPORT_REFRESH_MS * 2);
  expect(driftQuery).toHaveBeenCalledTimes(2);
  t.setActive(false);
  reset();
  await flush();
  expect(driftQuery).toHaveBeenCalledTimes(2);
  t.dispose();
});
