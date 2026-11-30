import { afterEach, describe, expect, it, vi } from 'vitest';
import { createComputed, createRoot } from 'solid-js';
import { unwrap } from 'solid-js/store';
import { normalizeSettings, type AppSettings } from '@shared/settings';
import { emptyCounts } from '@shared/activityCounts';
import type { PriceCatalogState } from '@shared/modelPrices';
import type { ActivityBucket, ActivityBucketDelta, ActivityBucketSnapshot, Credential, LogLine, UsageSnapshot } from '@shared/types';

// IPC clones the request before main normalizes it.
const api = {
  setSettings: async (s: AppSettings) => normalizeSettings(structuredClone(s)),
  activityBucketSnapshot: vi.fn<(days: number | null, includeHeld?: boolean) => Promise<ActivityBucketSnapshot>>().mockResolvedValue({ held: [], forecast: [], watermark: 0 }),
};
const stubWindow = () => vi.stubGlobal('window', { api, matchMedia: () => ({ matches: true, addEventListener: () => {} }) });
stubWindow();
const { activityBuckets, activityBucketStatus, forecastBuckets, holdActivityDays, history, initStore, liveActivityVersion, logs, now, retryStartup, setHistory, setLogs, setNow, setPage, setSnapshot, settings, settingsError, shownText, snapshot, storeStartup, subscribeActivityBuckets, updateSettings, updateTrayIconOptions } = await import('./store');
const { createPoolModel, poolRemaining } = await import('./components/poolModel');

const cred = (id: string, usedPercent: number): Credential => ({
  id, name: id, authIndex: id, provider: 'claude', label: id, note: null, email: null, lastUsedAt: null, disabled: false, canRefresh: true,
  status: 'active', statusMessage: null, priority: 0, cooldownUntil: null, observedAt: null, nextPick: false, preferred: false,
  weight: 1, plan: null, resetCredits: null,
  windows: [{ key: '5h', label: '5h', usedPercent, resetsAt: null, durationMs: null, status: null, scoped: false, resetCadence: null }],
});

describe('settings IPC serialization', () => {
  it('persists a placed chart when retained panel specs come from the reactive store', async () => {
    const board = settings().activity.board;
    const id = 'added-chart';
    const spec = { kind: 'accounts', metric: 'requests' } as const;
    const tiles = { kind: 'split', dir: 'column', sizes: [1, 1], children: [structuredClone(unwrap(board.tiles)), { kind: 'tile', id }] };
    const panels = { ...board.panels, [id]: spec };

    await updateSettings((draft) => { draft.activity.board = { version: board.version, tiles, panels, heightPx: board.heightPx }; });

    expect(settings().activity.board.tiles).toEqual(tiles);
    expect(settings().activity.board.panels).toEqual(panels);
    expect(settings().activity.board.panels[id]).toEqual(spec);
    expect(settingsError()).toBeNull();
  });

  it('keeps a threshold edit when its override is disabled before the save completes', async () => {
    const before = structuredClone(unwrap(settings().trayIcons));
    const warnAt = before.warnAtPercentUsed - 1;
    let releaseSave!: () => void;
    const pendingSave = new Promise<void>((resolve) => { releaseSave = resolve; });
    const save = api.setSettings;
    const ipc = vi.spyOn(api, 'setSettings').mockImplementation(async (draft) => {
      await pendingSave;
      return save(draft);
    });
    try {
      const edit = updateTrayIconOptions((options) => { options.warnAtPercentUsed = warnAt; });
      const disable = updateTrayIconOptions((options) => { options.warnColorEnabled = false; });
      releaseSave();
      await Promise.all([edit, disable]);
      expect(settings().trayIcons).toMatchObject({ warnAtPercentUsed: warnAt, warnColorEnabled: false });
    } finally {
      ipc.mockRestore();
      await updateSettings((d) => { d.trayIcons = before; });
    }
  });
});

describe('failed settings saves', () => {
  it('resolve, keep the saved settings, and report why until a save succeeds', async () => {
    const before = settings().general.sidebarCollapsed;
    vi.spyOn(api, 'setSettings').mockRejectedValueOnce(new Error('disk full'));

    await expect(updateSettings((d) => { d.general.sidebarCollapsed = !before; })).resolves.toBeUndefined();
    expect(settings().general.sidebarCollapsed).toBe(before);
    expect(settingsError()).toBe('disk full');

    await updateSettings((d) => { d.general.sidebarCollapsed = !before; });
    expect(settings().general.sidebarCollapsed).toBe(!before);
    expect(settingsError()).toBeNull();
  });
});

it('masks displayed log text according to Show emails while preserving the raw diagnostic line', async () => {
  const previous = logs();
  const showEmails = settings().dashboard.showEmails;
  const text = 'auth file changed: claude-person@example.com.json';
  setLogs([{ at: '2026-11-03T12:00:00Z', stream: 'stdout', text }]);
  try {
    await updateSettings((d) => { d.dashboard.showEmails = false; });
    expect(shownText(logs()[0]!.text)).toBe('auth file changed: •••@example.com.json');
    await updateSettings((d) => { d.dashboard.showEmails = true; });
    expect(shownText(logs()[0]!.text)).toBe(text);
    expect(logs()[0]!.text).toBe(text);
  } finally {
    setLogs(previous);
    await updateSettings((d) => { d.dashboard.showEmails = showEmails; });
  }
});
const snap = (...credentials: Credential[]): UsageSnapshot => ({ fetchedAt: '', strategy: 'round-robin', credentials });

function mockActivityEvents() {
  let live = () => {};
  let delta = (_value: ActivityBucketDelta) => {};
  let reset = () => {};
  let price = (_state: PriceCatalogState) => {};
  const logListeners = new Set<(line: LogLine) => void>();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', doc);
  const catalog: PriceCatalogState = { prices: {}, info: { fetchedAt: null, models: 0 } };
  const subscribe = () => () => {};
  Object.assign(api, {
    onOpenSettings: subscribe, onOpenProxy: subscribe, onActivityImport: subscribe, onArchiveMigration: subscribe,
    priceCatalog: async () => catalog,
    archiveMigrationState: async () => ({ state: 'idle', done: 0, total: 0 }),
    activityImportState: async () => ({ state: 'idle', filesDone: 0, filesTotal: 0, recordsImported: 0, error: null }),
    getSettings: async () => structuredClone(unwrap(settings())), usageLatest: async () => ({ snapshot: null, error: null }),
    proxyStatus: async () => null, usageHistory: async () => [], usageWindowSummaries: async () => [], usageObservedSpans: async () => [],
    proxyLogs: async () => [], taskbarDark: async () => true,
    onSnapshot: subscribe, onUsageError: subscribe, onProxyStatus: subscribe,
    onProxyLog: (cb: (line: LogLine) => void) => {
      const listener = (line: LogLine) => cb(line);
      logListeners.add(listener);
      return () => logListeners.delete(listener);
    },
    onMaximized: subscribe, onTaskbarDark: subscribe, onSettings: subscribe,
    onActivity: (cb: () => void) => { live = cb; return () => {}; },
    onActivityBuckets: (cb: (value: ActivityBucketDelta) => void) => { delta = cb; return () => {}; },
    onActivityReset: (cb: () => void) => { reset = cb; return () => {}; },
    onPriceCatalog: (cb: (state: PriceCatalogState) => void) => { price = cb; return () => {}; },
  });
  const show = (visible: boolean) => { doc.hidden = !visible; doc.dispatchEvent(new Event('visibilitychange')); };
  return { doc, live: () => live(), delta: (value: ActivityBucketDelta) => delta(value), reset: () => reset(), price: () => price(catalog), show, log: (line: LogLine) => logListeners.forEach((cb) => cb(line)) };
}

it('retries a failed startup read without registering the pre-read listeners again', async () => {
  vi.useFakeTimers();
  mockActivityEvents();
  const failure = new Error('settings unavailable');
  const getSettings = vi.spyOn(window.api, 'getSettings').mockRejectedValueOnce(failure);
  const onOpenSettings = vi.spyOn(window.api, 'onOpenSettings');
  const onSnapshot = vi.spyOn(window.api, 'onSnapshot');
  const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(initStore()).resolves.toBeUndefined();
    expect(storeStartup()).toEqual({ status: 'error', message: failure.message });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(onSnapshot).not.toHaveBeenCalled();

    await retryStartup();
    expect(storeStartup()).toEqual({ status: 'ready' });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(onSnapshot).toHaveBeenCalledTimes(1);
  } finally {
    getSettings.mockRestore();
    onOpenSettings.mockRestore();
    onSnapshot.mockRestore();
    logError.mockRestore();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    stubWindow();
  }
});

describe('proxy log batching', () => {
  const logLimit = 2_000;
  const makeLine = (i: number): LogLine => ({ at: '', stream: 'stdout', text: String(i) });

  async function startLogStore() {
    vi.useFakeTimers();
    const events = mockActivityEvents();
    const frames = new Map<number, FrameRequestCallback>();
    let id = 0;
    const request = vi.fn((callback: FrameRequestCallback) => { frames.set(++id, callback); return id; });
    const cancel = vi.fn((frame: number) => { frames.delete(frame); });
    vi.stubGlobal('requestAnimationFrame', request);
    vi.stubGlobal('cancelAnimationFrame', cancel);
    await initStore();
    const runFrame = () => {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(0);
    };
    return { ...events, request, cancel, runFrame };
  }

  afterEach(() => {
    setLogs([]);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    stubWindow();
  });

  it('publishes a burst once per frame, in order and within the log limit', async () => {
    const { log, request, runFrame } = await startLogStore();
    const existing = Array.from({ length: logLimit }, (_, i) => makeLine(i));
    const burst = [makeLine(logLimit), makeLine(logLimit + 1), makeLine(logLimit + 2)];
    setLogs(existing);
    const observe = vi.fn();
    createRoot((dispose) => {
      try {
        createComputed(() => observe(logs()));
        for (const line of burst) log(line);
        expect(observe).toHaveBeenCalledTimes(1);
        expect(request).toHaveBeenCalledTimes(1);

        runFrame();
        expect(observe).toHaveBeenCalledTimes(2);
        expect(logs()).toHaveLength(logLimit);
        expect(logs()).toEqual([...existing.slice(burst.length), ...burst]);
        expect(logs()[0]).toBe(existing[burst.length]);
      } finally { dispose(); }
    });
  });

  it('cancels pre-clear lines and lets subsequent lines wait for their own frame', async () => {
    const { log, request, cancel, runFrame } = await startLogStore();
    setLogs([makeLine(0)]);
    log(makeLine(1));
    setLogs([]);
    expect(cancel).toHaveBeenCalledWith(request.mock.results[0]!.value);
    expect(logs()).toEqual([]);

    const afterClear = makeLine(2);
    log(afterClear);
    request.mock.calls[0]![0](0);
    expect(logs()).toEqual([]);
    runFrame();
    expect(logs()).toEqual([afterClear]);
  });

  it('keeps the latest lines during hidden overflow and flushes them on reveal', async () => {
    const { doc, log, request, show, runFrame } = await startLogStore();
    const listen = vi.spyOn(doc, 'addEventListener');
    try {
      await initStore();
      expect(listen).not.toHaveBeenCalled();
      const incoming = Array.from({ length: 2 * logLimit + 7 }, (_, i) => makeLine(i));
      log(incoming[0]!);
      show(false);
      for (const line of incoming.slice(1)) log(line);
      runFrame();
      expect(request).toHaveBeenCalledTimes(1);
      expect(logs()).toEqual([]);

      show(true);
      expect(logs()).toEqual(incoming.slice(-logLimit));
      const revealed = logs();
      runFrame();
      expect(logs()).toBe(revealed);
    } finally { listen.mockRestore(); }
  });

  it('batches in a microtask when animation frames are unavailable', async () => {
    const { log } = await startLogStore();
    vi.stubGlobal('requestAnimationFrame', undefined);
    log(makeLine(0));
    setLogs(() => []);
    const first = makeLine(1);
    const second = makeLine(2);
    log(first);
    log(second);
    expect(logs()).toEqual([]);
    await Promise.resolve();
    expect(logs()).toEqual([first, second]);
  });
});

const bucketSnapshot = (start: number, watermark = start): ActivityBucketSnapshot => ({ held: [{ start } as ActivityBucket], forecast: [{ start } as ActivityBucket], watermark });
const liveBucket = (requests: number): ActivityBucket => ({ ...emptyCounts(), start: new Date().setMinutes(0, 0, 0), wholeDay: false, provider: 'claude', authIndex: 'a', model: 'm', client: null, requests });

describe('forecast activity evidence', () => {
  it('keeps pool capacity and forecasts fixed when the Activity page widens or narrows', async () => {
    const bucket: ActivityBucket = {
      ...emptyCounts(), start: 0, wholeDay: false, provider: 'claude', authIndex: 'a', model: 'm', client: null,
      requests: 1, inputTokens: 1, outputTokens: 1, costUsd: 1, uncachedCostUsd: 1,
    };
    const forecast = [bucket, { ...bucket, authIndex: 'b', costUsd: 3 }];
    const credentials = [cred('a', 20), cred('b', 80)];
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
        expect(api.activityBucketSnapshot).toHaveBeenLastCalledWith(days, true);
        expect(activityBuckets()).toEqual(pageBuckets);
        expect(forecastBuckets()).toEqual(forecast);
        createRoot((dispose) => {
          const model = createPoolModel(() => ({ provider: 'claude', credentials }), () => '5h', () => 'round-robin');
          expect(poolRemaining(credentials, '5h')).toBeCloseTo(35);
          expect(model.summary()!.remaining).toBeCloseTo(35);
          expectedProjection ??= model.projection();
          expect(model.projection()).toEqual(expectedProjection);
          dispose();
        });
      }
    } finally {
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
    const { live, delta, reset, show } = mockActivityEvents();
    const forecast = [liveBucket(1)];
    api.activityBucketSnapshot.mockResolvedValueOnce({ watermark: 1, held: [], forecast });
    try {
      await initStore();
      expect(api.activityBucketSnapshot).toHaveBeenLastCalledWith(31, false);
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
      setPage('dashboard');
      await Promise.resolve();
      expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(1);
      expect(api.activityBucketSnapshot).toHaveBeenLastCalledWith(31, false);

      // Subscribing fetches held buckets once; ref-counting holds across multiple subscribers.
      api.activityBucketSnapshot.mockResolvedValueOnce({ watermark: 2, held: [liveBucket(2)], forecast: [] });
      const stopFirst = subscribeActivityBuckets(), stopSecond = subscribeActivityBuckets();
      try {
        await Promise.resolve();
        await Promise.resolve();
        expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(2);
        expect(api.activityBucketSnapshot).toHaveBeenLastCalledWith(31, true);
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
      delta({ watermark: 5, buckets: [liveBucket(5)] });
      expect(activityBuckets()).toEqual([liveBucket(4)]);
      expect(api.activityBucketSnapshot).toHaveBeenCalledTimes(3);

      let finishForecast!: (value: ActivityBucketSnapshot) => void;
      api.activityBucketSnapshot.mockReturnValueOnce(new Promise((resolve) => { finishForecast = resolve; }))
        .mockResolvedValueOnce({ watermark: 5, held: [liveBucket(5)], forecast });
      reset();
      setPage('settings');
      setPage('dashboard');
      expect(api.activityBucketSnapshot).toHaveBeenLastCalledWith(31, false);
      const resume = subscribeActivityBuckets();
      try {
        expect(activityBucketStatus()).toBe('loading');
        finishForecast({ watermark: 5, held: [], forecast });
        await Promise.resolve();
        await Promise.resolve();
        expect(api.activityBucketSnapshot).toHaveBeenLastCalledWith(31, true);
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

// Keyed lists (<For>) keep a row, and its local state, only while its item keeps its identity.
describe('store keeps object identity across updates', () => {
  it('snapshot: each credential survives a poll, even reordered', () => {
    setSnapshot(snap(cred('a', 10), cred('b', 20)));
    const [a, b] = snapshot()!.credentials;
    setSnapshot(snap(cred('b', 25), cred('a', 10)));
    const [first, second] = snapshot()!.credentials;
    expect(first).toBe(b);
    expect(second).toBe(a);
    expect(first?.windows[0]?.usedPercent).toBe(25);
  });

  it('settings: tray items survive a save that edits one of them', async () => {
    const before = [...settings().trayIcons.items];
    expect(before.length).toBeGreaterThan(1);
    await updateSettings((d) => void (d.trayIcons.items[0]!.look = { ...d.trayIcons.items[0]!.look, color: '#123456' }));
    const after = settings().trayIcons.items;
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[0]?.look.color).toBe('#123456');
  });
});
