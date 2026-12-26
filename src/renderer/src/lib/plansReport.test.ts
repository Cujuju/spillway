import { createRoot, createSignal } from 'solid-js';
import { afterEach, expect, it, vi } from 'vitest';
import { HISTORY_SAMPLE_SPACING_MS } from '@shared/usageWindows';
import { DEFAULT_SETTINGS } from '@shared/settings';
import type { PlanMeasurements, PlanMeasurementsMode } from '@shared/planValue';
import type { ActivityDayTotal, Credential, UsageSnapshot } from '@shared/types';

const cred = (id = 'claude-1'): Credential => ({
  id, name: id, authIndex: 'auth-1', provider: 'claude', label: 'one@example.org',
  email: 'one@example.org', apiKey: null, plan: { tier: 'default_claude_ai', label: 'Pro' },
  windows: [], status: 'ok', disabled: false, note: '', priority: 0, observedAt: null,
  resetCredits: null,
} as unknown as Credential);

const snap = (fetchedAt: string, usedPercent = 10, observedAt: string | null = null): UsageSnapshot => ({
  fetchedAt, strategy: 'round-robin', credentials: [{
    ...cred(), observedAt: fetchedAt,
    windows: [{
      key: 'seven_day', label: 'Weekly', usedPercent, observedAt, resetsAt: null,
      durationMs: null, resetCadence: null, scoped: false, status: null,
    }],
  }],
});

vi.mock('../store', () => {
  const [snapshot, setSnapshot] = createSignal<UsageSnapshot | null>(snap('2026-12-14T10:00:00Z'));
  const [settings, setSettings] = createSignal(DEFAULT_SETTINGS);
  const [now] = createSignal(Date.parse('2026-12-14T12:00:00Z'));
  return { snapshot, setSnapshot, settings, setSettings, now };
});

const { setSnapshot, setSettings } = await import('../store') as unknown as {
  setSnapshot: (s: UsageSnapshot | null) => void;
  setSettings: (s: typeof DEFAULT_SETTINGS) => void;
};
const { createPlansReport } = await import('./plansReport');

let onActivityCb: (() => void) | undefined;
let onResetCb: (() => void) | undefined;

const api = {
  activityPlanMeasurements: vi.fn<(mode?: PlanMeasurementsMode) => Promise<PlanMeasurements>>(),
  activityTotals: vi.fn<() => Promise<ActivityDayTotal[]>>(),
  onActivity: vi.fn((cb: () => void) => { onActivityCb = cb; return () => { onActivityCb = undefined; }; }),
  onActivityReset: vi.fn((cb: () => void) => { onResetCb = cb; return () => { onResetCb = undefined; }; }),
};

function setupEnv() {
  vi.stubGlobal('window', { api });
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', doc);
  return {
    show: (visible: boolean) => { doc.hidden = !visible; doc.dispatchEvent(new Event('visibilitychange')); },
  };
}

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const dayTotal = (costUsd: number): ActivityDayTotal => ({
  day: '2026-12-14', provider: 'claude', authIndex: 'auth-1', model: 'claude-opus-4-5',
  requests: 1, failed: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0,
  costUsd, uncachedCostUsd: costUsd, latencyCount: 0, latencySumMs: 0, ttftCount: 0, ttftSumMs: 0,
  decodeCount: 0, decodeMs: 0, decodeTokens: 0, measuredDecodeCount: 0, measuredDecodeMs: 0, measuredDecodeTokens: 0,
} as ActivityDayTotal);

afterEach(() => {
  api.activityPlanMeasurements.mockReset();
  api.activityTotals.mockReset();
  api.onActivity.mockClear();
  api.onActivityReset.mockClear();
  onActivityCb = undefined;
  onResetCb = undefined;
  setSnapshot(snap('2026-12-14T10:00:00Z'));
  setSettings(DEFAULT_SETTINGS);
  vi.unstubAllGlobals();
});

it('shows local measurements immediately while ClickHouse loads in the background, then upgrades in place', async () => {
  setupEnv();
  let resolveFull!: (m: PlanMeasurements) => void;
  api.activityPlanMeasurements
    .mockResolvedValueOnce({ summaries: [], source: 'off', remoteSpend: [], remotePending: true })
    .mockReturnValueOnce(new Promise((resolve) => { resolveFull = resolve; }));
  api.activityTotals.mockResolvedValue([dayTotal(12)]);

  let dispose!: () => void;
  let state!: ReturnType<typeof createPlansReport>;
  createRoot((stop) => {
    dispose = stop;
    const [active] = createSignal(true);
    state = createPlansReport(active);
  });
  try {
    await flush();
    expect(api.activityPlanMeasurements.mock.calls).toEqual([['fast'], ['full']]);
    expect(state.remotePending()).toBe(true);
    expect(state.report()?.source).toBe('off');
    expect(state.report()?.total.monthToDateUsd).toBe(12);

    resolveFull({ summaries: [], source: 'ok', remoteSpend: [{ day: '2026-12-14', authIndex: 'auth-1', costUsd: 8 }], remotePending: false });
    await flush();
    expect(state.remotePending()).toBe(false);
    expect(state.report()?.source).toBe('ok');
    expect(state.report()?.total.monthToDateUsd).toBe(20);
  } finally { dispose(); }
});

it('ignores poll and merged credential timestamps but refreshes on window observations and resets', async () => {
  setupEnv();
  api.activityPlanMeasurements.mockResolvedValue({ summaries: [], source: 'off', remoteSpend: [], remotePending: false });
  api.activityTotals.mockResolvedValue([]);
  const dispose = createRoot((stop) => {
    createPlansReport(() => true);
    return stop;
  });
  try {
    await flush();
    setSnapshot(snap('2026-12-14T10:00:02Z'));
    await flush();
    expect(api.activityPlanMeasurements).toHaveBeenCalledTimes(1);

    const observed = '2026-12-14T10:00:03Z';
    setSnapshot(snap('2026-12-14T10:00:04Z', 10, observed));
    await flush();
    expect(api.activityPlanMeasurements).toHaveBeenCalledTimes(2);
    setSnapshot(snap('2026-12-14T10:00:06Z', 10, observed));
    await flush();
    expect(api.activityPlanMeasurements).toHaveBeenCalledTimes(2);

    onResetCb?.();
    expect(api.activityPlanMeasurements).toHaveBeenCalledTimes(3);
    await flush();
  } finally { dispose(); }
});

it('does not discard an in-flight load when quota changes before it finishes', async () => {
  setupEnv();
  let resolveFirst!: (m: PlanMeasurements) => void;
  api.activityPlanMeasurements
    .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }))
    .mockResolvedValueOnce({ summaries: [], source: 'ok', remoteSpend: [{ day: '2026-12-14', authIndex: 'auth-1', costUsd: 5 }], remotePending: false });
  api.activityTotals.mockResolvedValue([dayTotal(10)]);

  let dispose!: () => void;
  let state!: ReturnType<typeof createPlansReport>;
  createRoot((stop) => {
    dispose = stop;
    const [active] = createSignal(true);
    state = createPlansReport(active);
  });
  try {
    await flush();
    expect(api.activityPlanMeasurements).toHaveBeenCalledTimes(1);
    // Usage increases while the initial load is still in flight; it must queue instead of canceling.
    setSnapshot(snap('2026-12-14T10:01:00Z', 11));
    await flush();
    expect(api.activityPlanMeasurements).toHaveBeenCalledTimes(1);

    resolveFirst({ summaries: [], source: 'ok', remoteSpend: [], remotePending: false });
    await flush();
    expect(api.activityPlanMeasurements.mock.calls).toEqual([['fast'], ['full']]);
    expect(state.report()?.total.monthToDateUsd).toBe(15);
  } finally { dispose(); }
});

it('defers refreshes while hidden, flushes on reveal, and recovers on retry', async () => {
  const { show } = setupEnv();
  api.activityPlanMeasurements
    .mockResolvedValueOnce({ summaries: [], source: 'unavailable', remoteSpend: [], remotePending: false })
    .mockResolvedValueOnce({ summaries: [], source: 'ok', remoteSpend: [], remotePending: false })
    .mockResolvedValueOnce({ summaries: [], source: 'ok', remoteSpend: [{ day: '2026-12-14', authIndex: 'auth-1', costUsd: 3 }], remotePending: false });
  api.activityTotals.mockResolvedValue([dayTotal(7)]);

  let dispose!: () => void;
  let state!: ReturnType<typeof createPlansReport>;
  createRoot((stop) => {
    dispose = stop;
    const [active] = createSignal(true);
    state = createPlansReport(active);
  });
  try {
    await flush();
    expect(state.report()?.source).toBe('unavailable');

    // Explicit retry forces a refresh call.
    state.retry();
    await flush();
    expect(api.activityPlanMeasurements).toHaveBeenLastCalledWith('refresh');
    expect(state.report()?.source).toBe('ok');

    // While hidden, quota polls and activity resets defer without IPC calls.
    show(false);
    setSnapshot(snap('2026-12-14T10:02:00Z', 11));
    onActivityCb?.();
    onResetCb?.();
    await flush();
    expect(api.activityPlanMeasurements).toHaveBeenCalledTimes(2);

    // Reveal flushes deferred refreshes once.
    show(true);
    await flush();
    expect(api.activityPlanMeasurements).toHaveBeenCalledTimes(3);
    expect(state.report()?.total.monthToDateUsd).toBe(10);
  } finally { dispose(); }
});

it('does not start full after hiding during fast, and does not start queued work after unmount', async () => {
  const { show } = setupEnv();
  let resolveFast!: (m: PlanMeasurements) => void;
  api.activityPlanMeasurements
    .mockReturnValueOnce(new Promise((resolve) => { resolveFast = resolve; }))
    .mockResolvedValue({ summaries: [], source: 'ok', remoteSpend: [], remotePending: false });
  api.activityTotals.mockResolvedValue([dayTotal(4)]);

  let dispose!: () => void;
  let state!: ReturnType<typeof createPlansReport>;
  createRoot((stop) => {
    dispose = stop;
    const [active] = createSignal(true);
    state = createPlansReport(active);
  });
  try {
    await flush();
    expect(api.activityPlanMeasurements.mock.calls).toEqual([['fast']]);
    // Hide the window before fast resolves: full must defer until reveal.
    show(false);
    resolveFast({ summaries: [], source: 'off', remoteSpend: [], remotePending: true });
    await flush();
    expect(api.activityPlanMeasurements.mock.calls).toEqual([['fast']]);
    expect(state.remotePending()).toBe(true);

    // Reveal resumes the deferred full upgrade.
    let resolveFull!: (m: PlanMeasurements) => void;
    api.activityPlanMeasurements.mockReturnValueOnce(new Promise((resolve) => { resolveFull = resolve; }));
    show(true);
    await flush();
    expect(api.activityPlanMeasurements.mock.calls).toEqual([['fast'], ['full']]);

    // Queue a poll tick while full is in flight, then dispose before full finishes.
    setSnapshot(snap('2026-12-14T10:05:00Z', 12));
    dispose();
    resolveFull({ summaries: [], source: 'ok', remoteSpend: [], remotePending: false });
    await flush();
    expect(api.activityPlanMeasurements.mock.calls).toEqual([['fast'], ['full']]);
  } finally { dispose(); }
});

it('propagates unmatched summaries and refreshes measurements when manual account aliases change', async () => {
  setupEnv();
  const unmatched = [{
    sourceId: 'remote-1', sourceLabel: 'Laptop', provider: 'claude', authIndex: 'rem-auth',
    requests: 3, lastSeenAt: '2026-12-14T10:00:00Z', reason: 'no-links' as const,
  }];
  api.activityPlanMeasurements
    .mockResolvedValueOnce({ summaries: [], source: 'partial', remoteSpend: [], unmatched, sourceLabels: { 'remote-1': 'Laptop' }, remotePending: false })
    .mockResolvedValueOnce({ summaries: [], source: 'ok', remoteSpend: [{ day: '2026-12-14', authIndex: 'auth-1', costUsd: 12 }], unmatched: [], sourceLabels: { 'remote-1': 'Laptop' }, remotePending: false });
  api.activityTotals.mockResolvedValue([dayTotal(4)]);

  let dispose!: () => void;
  let state!: ReturnType<typeof createPlansReport>;
  createRoot((stop) => {
    dispose = stop;
    const [active] = createSignal(true);
    state = createPlansReport(active);
  });
  try {
    await flush();
    expect(state.report()?.source).toBe('partial');
    expect(state.report()?.unmatched).toEqual(unmatched);
    expect(state.report()?.sourceLabels).toEqual({ 'remote-1': 'Laptop' });

    setSettings({
      ...DEFAULT_SETTINGS,
      activity: { ...DEFAULT_SETTINGS.activity, planAccountAliases: { '["remote-1","claude","rem-auth"]': 'claude-1' } },
    });
    await flush();
    expect(api.activityPlanMeasurements.mock.calls).toEqual([['fast'], ['full']]);
    expect(state.report()?.source).toBe('ok');
    expect(state.report()?.unmatched).toEqual([]);
    expect(state.report()?.total.monthToDateUsd).toBe(16);
  } finally { dispose(); }
});

it('refreshes remote data at cache expiry and recovers failed reads on an unchanged poll', async () => {
  vi.useFakeTimers();
  const { show } = setupEnv();
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  api.activityPlanMeasurements
    .mockResolvedValueOnce({ summaries: [], source: 'ok', remoteSpend: [], remotePending: false })
    .mockRejectedValueOnce(new Error('worker unavailable'))
    .mockResolvedValueOnce({ summaries: [], source: 'unavailable', remoteSpend: [], remotePending: false })
    .mockResolvedValue({ summaries: [], source: 'off', remoteSpend: [], remotePending: false });
  api.activityTotals.mockResolvedValue([]);
  const dispose = createRoot((stop) => {
    createPlansReport(() => true);
    return stop;
  });
  try {
    await flush();
    show(false);
    await vi.advanceTimersByTimeAsync(HISTORY_SAMPLE_SPACING_MS);
    expect(api.activityPlanMeasurements).toHaveBeenCalledTimes(1);
    show(true);
    await flush();
    expect(error).toHaveBeenCalledOnce();
    setSnapshot(snap('2026-12-14T10:05:02Z'));
    await flush();
    setSnapshot(snap('2026-12-14T10:05:04Z'));
    await flush();
    await vi.advanceTimersByTimeAsync(HISTORY_SAMPLE_SPACING_MS);
    expect(api.activityPlanMeasurements.mock.calls).toEqual([['fast'], ['full'], ['fast'], ['full']]);
  } finally {
    dispose();
    error.mockRestore();
    vi.useRealTimers();
  }
});

it('is pending while either read of a refresh is under way', async () => {
  setupEnv();
  const measured: PlanMeasurements = { summaries: [], source: 'off', remoteSpend: [], remotePending: false };
  api.activityPlanMeasurements.mockResolvedValue(measured);
  api.activityTotals.mockResolvedValue([]);
  let dispose!: () => void;
  let state!: ReturnType<typeof createPlansReport>;
  createRoot((stop) => {
    dispose = stop;
    const [active] = createSignal(true);
    state = createPlansReport(active);
  });
  try {
    expect(state.pending()).toBe(true);
    await flush();
    expect(state.pending()).toBe(false);
    let answer!: (m: PlanMeasurements) => void;
    api.activityPlanMeasurements.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    onResetCb!();
    await flush();
    expect(state.pending()).toBe(true);
    answer(measured);
    await flush();
    expect(state.pending()).toBe(false);
  } finally { dispose(); }
});
