import { vi } from 'vitest';
import { unwrap } from 'solid-js/store';
import { normalizeSettings, type AppSettings } from '@shared/settings';
import type { PriceCatalogState } from '@shared/modelPrices';
import type { QuotaWindowSummary } from '@shared/quotaValue';
import type { ActivityBucketDelta, ActivityBucketSnapshot, Credential, LogLine, UsageSnapshot } from '@shared/types';

// IPC clones the request before main normalizes it.
const api = {
  setSettings: async (s: AppSettings) => normalizeSettings(structuredClone(s)),
  activityBucketSnapshot: vi.fn<(days: number | null, includeHeld?: boolean, includeForecast?: boolean) => Promise<ActivityBucketSnapshot>>().mockResolvedValue({ held: [], forecast: [], watermark: 0 }),
  activityPlanWindows: vi.fn<() => Promise<QuotaWindowSummary[]>>().mockResolvedValue([]),
};
const stubWindow = () => vi.stubGlobal('window', { api, matchMedia: () => ({ matches: true, addEventListener: () => {} }) });
stubWindow();
const store = await import('./store');

const cred = (id: string, usedPercent: number): Credential => ({
  id, name: id, authIndex: id, provider: 'claude', label: id, note: null, email: null, lastUsedAt: null, disabled: false, canRefresh: true,
  status: 'active', statusMessage: null, priority: 0, cooldownUntil: null, observedAt: null, nextPick: false, preferred: false,
  weight: 1, plan: null, resetCredits: null,
  windows: [{ key: '5h', label: '5h', usedPercent, resetsAt: null, durationMs: null, status: null, scoped: false, resetCadence: null }],
});

const snap = (...credentials: Credential[]): UsageSnapshot => ({ fetchedAt: '', strategy: 'round-robin', credentials });

function mockActivityEvents() {
  let live = () => {};
  let delta = (_value: ActivityBucketDelta) => {};
  const onActivityBuckets = vi.fn((cb: (value: ActivityBucketDelta) => void, _delivery?: 'notify') => {
    delta = cb;
    return vi.fn(() => { delta = () => {}; });
  });
  let reset = () => {};
  let price = (_state: PriceCatalogState) => {};
  const logListeners = new Set<(line: LogLine) => void>();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', doc);
  const catalog: PriceCatalogState = { prices: {}, info: { fetchedAt: null, models: 0 } };
  const subscribe = () => () => {};
  Object.assign(api, {
    onOpenSettings: subscribe, onOpenProxy: subscribe, onActivityImport: subscribe, onArchiveMigration: subscribe,
    onActivityCompaction: subscribe, compactActivityStorage: async () => {},
    activityCompactionState: async () => ({ state: 'idle', done: 0, total: 0, beforeBytes: 0, afterBytes: 0, message: null }),
    activityCompactionStatus: async () => ({
      fileBytes: 0, freeBytes: 0, liveBytes: 0, requiredFreeBytes: 0, availableBytes: 0, compactable: false,
    }),
    priceCatalog: async () => catalog,
    archiveMigrationState: async () => ({ state: 'idle', done: 0, total: 0 }),
    activityImportState: async () => ({ state: 'idle', filesDone: 0, filesTotal: 0, recordsImported: 0, error: null }),
    getSettings: async () => structuredClone(unwrap(store.settings())), usageLatest: async () => ({ snapshot: null, error: null }),
    proxyStatus: async () => null, usageHistory: async () => [], usageWindowSummaries: async () => [], usageObservedSpans: async () => [],
    proxyLogs: async () => [], taskbarDark: async () => true,
    onSnapshot: subscribe, onUsageError: subscribe, onProxyStatus: subscribe,
    onProxyLog: (cb: (line: LogLine) => void) => {
      const listener = (line: LogLine) => cb(line);
      logListeners.add(listener);
      return () => logListeners.delete(listener);
    },
    onMaximized: subscribe, onTaskbarDark: subscribe, onSettings: subscribe, onResync: subscribe,
    onActivity: (cb: () => void) => { live = cb; return () => { if (live === cb) live = () => {}; }; },
    onActivityBuckets,
    onActivityReset: (cb: () => void) => { reset = cb; return () => {}; },
    onPriceCatalog: (cb: (state: PriceCatalogState) => void) => { price = cb; return () => {}; },
  });
  const show = (visible: boolean) => { doc.hidden = !visible; doc.dispatchEvent(new Event('visibilitychange')); };
  return { doc, onActivityBuckets, live: () => live(), delta: (value: ActivityBucketDelta) => delta(value), reset: () => reset(), price: () => price(catalog), show, log: (line: LogLine) => logListeners.forEach((cb) => cb(line)) };
}

export { api, cred, mockActivityEvents, snap, store, stubWindow };
