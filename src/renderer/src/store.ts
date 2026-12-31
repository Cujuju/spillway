import type { ActiveEarlyReset, EarlyResetDismissal, EarlyResetDismissalInput } from '@shared/earlyResets';
import type { ActivityCompactionState, ActivityImportState, ArchiveMigrationState } from '@shared/ipc';
import { createComputed, createMemo, createRoot, createSignal, on } from 'solid-js';
import { unwrap } from 'solid-js/store';
import { DEFAULT_SETTINGS, type AppSettings } from '@shared/settings';
import { maskEmails, maskSnapshot } from '@shared/privacy';
import { rollPastResets } from '@shared/usageWindows';
import { msToNextMinute } from '@shared/resetTime';
import { resolveTheme, THEMES, type Theme } from '@shared/themes';
import { paintTheme } from './lib/theme';
import { persistedSignal } from './lib/persisted';
import { createReconciled } from './lib/reconciled';
import { createActivityBucketStore } from './activityBucketStore';
import { installCatalogPrices, type PriceCatalogInfo, type PriceCatalogState } from '@shared/modelPrices';
import type { HistorySample, LogLine, ObservedSpan, ProxyStatus, UsageSnapshot, WindowSummary } from '@shared/types';

const PAGES = ['dashboard', 'activity', 'providers', 'proxy', 'logs', 'settings', 'help'] as const;
export type Page = (typeof PAGES)[number];

const api = window.api;

export type StoreStartup = { status: 'loading' } | { status: 'ready' } | { status: 'error'; message: string };
const [storeStartup, setStoreStartup] = createSignal<StoreStartup>({ status: 'loading' });
export { storeStartup };

export const [page, setPage] = persistedSignal<Page>('page', 'dashboard', PAGES);

const SETTINGS_SECTIONS = ['general', 'appearance', 'notifications', 'startup', 'mobile', 'proxy', 'windowStart', 'dashboard', 'updates', 'capture', 'storage', 'clickhouse', 'planPrices', 'instances', 'about'] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
/** Retired section ids still in saved state, mapped to the section that now holds their settings. */
const RETIRED_SECTIONS = { advanced: 'storage', window: 'general', trayIcons: 'general' } as const satisfies Record<string, SettingsSection>;
type RetiredSection = keyof typeof RETIRED_SECTIONS;
const isRetired = (s: string): s is RetiredSection => Object.hasOwn(RETIRED_SECTIONS, s);
/** Lives here, not in the Settings page, so other views can open a section directly. */
const [storedSection, setStoredSection] = persistedSignal<SettingsSection | RetiredSection>('settingsSection', 'general', [...SETTINGS_SECTIONS, ...(Object.keys(RETIRED_SECTIONS) as RetiredSection[])]);
export const settingsSection = (): SettingsSection => {
  const section = storedSection();
  return isRetired(section) ? RETIRED_SECTIONS[section] : section;
};
export const setSettingsSection = (section: SettingsSection) => setStoredSection(section);
export function openSettings(section: SettingsSection): void {
  setSettingsSection(section);
  setPage('settings');
}
export const [settings, setSettingsSignal] = createReconciled<AppSettings>(DEFAULT_SETTINGS);
/** Ticks on each wall-clock minute so countdowns re-render without each component owning a timer. */
export const [now, setNow] = createSignal(Date.now());
const [rawSnapshot, setRawSnapshot] = createSignal<UsageSnapshot | null>(null);
export const setSnapshot = setRawSnapshot;
const [shownSnapshot, setShownSnapshot] = createReconciled<UsageSnapshot | null>(null);
createRoot(() =>
  createComputed(() => {
    const raw = rawSnapshot();
    const s = raw && rollPastResets(raw, now());
    setShownSnapshot(s && !settings().dashboard.showEmails ? maskSnapshot(s) : s);
  }),
);
/** Free text that may hold an email (errors, stored notices), masked on read so toggling "Show emails" applies. */
export const shownText = (text: string): string => (settings().dashboard.showEmails ? text : maskEmails(text));
/**
 * What the UI shows: the latest snapshot with windows past their reset rolled to zero, emails masked
 * unless "Show emails" is on.
 */
export const snapshot = shownSnapshot;
export const [usageError, setUsageError] = createSignal<string | null>(null);
export const [history, setHistory] = createSignal<HistorySample[]>([]);
export const [detectedEarlyResets, setDetectedEarlyResets] = createSignal<ActiveEarlyReset[] | null>(null);
export const [earlyResetDismissals, setEarlyResetDismissals] = createSignal<EarlyResetDismissal[]>([]);
export async function dismissEarlyResets(entries: EarlyResetDismissalInput[]): Promise<void> {
  if (!entries.length) return;
  try {
    setEarlyResetDismissals(await api.dismissEarlyResets(entries));
  } catch { /* older remote instance without synced dismissals */ }
}
export const [windowSummaries, setWindowSummaries] = createSignal<WindowSummary[]>([]);
export const [observedSpans, setObservedSpans] = createSignal<ObservedSpan[]>([]);
export const [proxyStatus, setProxyStatus] = createSignal<ProxyStatus | null>(null);
const [logs, replaceLogs] = createSignal<LogLine[]>([]);
export { logs };
export const [activityImport, setActivityImport] = createSignal<ActivityImportState>({ state: 'idle', filesDone: 0, filesTotal: 0, recordsImported: 0, error: null });
/** One-time re-encoding of recorded bodies; the Activity worker answers nothing else meanwhile. */
export const [archiveMigration, setArchiveMigration] = createSignal<ArchiveMigrationState>({ state: 'idle', done: 0, total: 0 });
export const [activityCompaction, setActivityCompaction] = createSignal<ActivityCompactionState>({
  state: 'idle', done: 0, total: 0, beforeBytes: 0, afterBytes: 0, message: null,
});
export const [maximized, setMaximized] = createSignal(false);
export const [taskbarDark, setTaskbarDark] = createSignal(true);
export const [priceCatalogInfo, setPriceCatalogInfo] = createSignal<PriceCatalogInfo>({ fetchedAt: null, models: 0 });
const applyPriceCatalog = (state: PriceCatalogState) => { installCatalogPrices(state.prices); setPriceCatalogInfo(state.info); };

const isDocumentHidden = () => typeof document !== 'undefined' && document.hidden;
const bucketStore = createActivityBucketStore(api, page, isDocumentHidden);
export const {
  activityBuckets, setActivityBuckets, activityBucketStatus, liveActivityVersion, setLiveActivityVersion,
  forecastBuckets, setForecastBuckets, sessionValues,
  holdActivityDays, subscribeActivityBuckets,
} = bucketStore;

// Plans estimates read the account set and stored history; refresh when either changes shape.
createRoot(() => {
  const estimateInputs = createMemo(() => JSON.stringify([(rawSnapshot()?.credentials ?? []).map((c) => c.id).sort(), history().length === 0]));
  createComputed(on(estimateInputs, () => bucketStore.refreshSessionValues(), { defer: true }));
});

const MAX_LOG_LINES = 2_000;
let pendingLogs: LogLine[] = [];
let nextPendingLog = 0;
let scheduledLogFlush: { frame?: number } | undefined;

function cancelLogFlush(): void {
  const frame = scheduledLogFlush?.frame;
  scheduledLogFlush = undefined;
  if (frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
}

export const setLogs: typeof replaceLogs = <U extends LogLine[]>(next: Exclude<U, Function> | ((prev: LogLine[]) => U)): U => {
  cancelLogFlush();
  pendingLogs = [];
  nextPendingLog = 0;
  return replaceLogs<U>(next);
};

function flushPendingLogs(): void {
  if (!pendingLogs.length) return;
  const pending = pendingLogs;
  const oldest = pending.length === MAX_LOG_LINES ? nextPendingLog : 0;
  pendingLogs = [];
  nextPendingLog = 0;
  replaceLogs((previous) => {
    const keepFrom = Math.max(0, previous.length + pending.length - MAX_LOG_LINES);
    return [...previous.slice(keepFrom), ...pending.slice(oldest), ...pending.slice(0, oldest)];
  });
}

function enqueueProxyLog(line: LogLine): void {
  pendingLogs[nextPendingLog] = line;
  nextPendingLog = (nextPendingLog + 1) % MAX_LOG_LINES;
  if (scheduledLogFlush || isDocumentHidden()) return;
  const scheduled: { frame?: number } = {};
  scheduledLogFlush = scheduled;
  const flush = () => {
    if (scheduledLogFlush !== scheduled) return;
    scheduledLogFlush = undefined;
    if (!isDocumentHidden()) flushPendingLogs();
  };
  if (typeof requestAnimationFrame === 'function') scheduled.frame = requestAnimationFrame(flush);
  else queueMicrotask(flush);
}

const logKey = ({ at, stream, text }: LogLine) => JSON.stringify([at, stream, text]);

/** Main's stored lines, then those that arrived after the last one it had stored. */
function mergeStartupLogs(stored: LogLine[]): void {
  flushPendingLogs();
  const held = new Set(stored.map(logKey));
  const lastArrived = logs().findLastIndex((line) => held.has(logKey(line)));
  setLogs([...stored, ...logs().slice(lastArrived + 1)].slice(-MAX_LOG_LINES));
}

/** History refetch after a snapshot is cheap (local file) and keeps the chart current. */
const HISTORY_REFRESH_MS = 5 * 60_000;

async function saveSettings(next: AppSettings): Promise<void> {
  // Edits can copy store-backed values into the draft; IPC cannot clone Solid proxies.
  setSettingsSignal(await api.setSettings(unwrap(next)));
}

/** Why the last settings save failed; cleared by the next one that succeeds. The app shell shows it. */
export const [settingsError, setSettingsError] = createSignal<string | null>(null);

/** Set from a dropped connection until the settings held here are the server's again. */
let settingsStale = false;
let settingsReread: Promise<void> | undefined;

function receiveSettings(next: AppSettings): void {
  settingsStale = false;
  setSettingsSignal(next);
}

let pendingSave = Promise.resolve();

/** Applies `fn` to the settings and saves them all, after earlier edits so none is undone. Never rejects: a failure lands in `settingsError`. */
export function updateSettings(fn: (draft: AppSettings) => void): Promise<void> {
  pendingSave = pendingSave.then(async () => {
    try {
      // A save sends every setting, so a stale copy would undo changes made elsewhere.
      if (settingsStale) await settingsReread;
      if (settingsStale) receiveSettings(await api.getSettings());
      const draft = structuredClone(unwrap(settings()));
      fn(draft);
      await saveSettings(draft);
      setSettingsError(null);
    } catch (e) {
      setSettingsError(e instanceof Error ? e.message : String(e));
    }
  });
  return pendingSave;
}

type TrayIconOptions = Omit<AppSettings['trayIcons'], 'items' | 'savedColors'>;

export const updateTrayIconOptions = (edit: (options: TrayIconOptions) => void): Promise<void> =>
  updateSettings((draft) => edit(draft.trayIcons));

const prefersDark = window.matchMedia('(prefers-color-scheme: dark)');
/** The applied theme, resolved from the setting and the OS preference. */
export const [activeTheme, setActiveTheme] = createSignal<Theme>(THEMES[0]!);

function applyTheme(choice: string): void {
  const theme = resolveTheme(choice, prefersDark.matches);
  paintTheme(document.documentElement, theme);
  setActiveTheme(theme);
}

let stopProxyLog: (() => void) | undefined;
let visibilityDocument: Document | undefined;

function onVisibilityChange(): void {
  cancelLogFlush();
  if (isDocumentHidden()) {
    bucketStore.hide();
    return;
  }
  flushPendingLogs();
  bucketStore.reveal();
}

let receivedCatalogEvent = false;
let receivedImportEvent = false;
let receivedMigrationEvent = false;
let receivedCompactionEvent = false;
let receivedSnapshotEvent = false;
let receivedDismissalEvent = false;
let receivedUsageErrorEvent = false;
let receivedStatusEvent = false;
let receivedTaskbarEvent = false;
let receivedSettingsEvent = false;
let reloadActivity: (() => void) | undefined;

function reportStartupError(err: unknown): void {
  console.error('[store] startup failed:', err);
  setStoreStartup({ status: 'error', message: err instanceof Error ? err.message : String(err) });
}

let resyncs = 0;
let missedDuringStartup = false;

/** Reads one value again. An event about it that arrives meanwhile is newer, and so is a later resync. */
async function reread<T>(events: ((cb: () => void) => () => void)[], read: () => Promise<T>, apply: (value: T) => void): Promise<void> {
  const run = resyncs;
  let newer = false;
  const stops = events.map((subscribe) => subscribe(() => { newer = true; }));
  try {
    const value = await read();
    if (!newer && run === resyncs) apply(value);
  } catch (err) {
    console.error('[store] reread after a dropped connection failed:', err);
  } finally {
    for (const stop of stops) stop();
  }
}

async function rereadLogs(): Promise<void> {
  const arrived: LogLine[] = [];
  const stop = api.onProxyLog((line) => arrived.push(line));
  await reread([], api.proxyLogs, (lines) => {
    const held = new Set(lines.map(logKey));
    setLogs([...lines, ...arrived.filter((line) => !held.has(logKey(line)))].slice(-MAX_LOG_LINES));
  });
  stop();
}

/** Catches up on whatever changed while the event stream was down. */
function resync(): void {
  if (storeStartup().status !== 'ready') {
    missedDuringStartup = true;
    return;
  }
  resyncs++;
  settingsStale = true;
  settingsReread = reread([api.onSettings], api.getSettings, receiveSettings);
  const usage = api.usageLatest();
  void reread([api.onSnapshot], () => usage, (latest) => { setSnapshot(latest.snapshot); });
  void reread([api.onSnapshot, api.onUsageError], () => usage, (latest) => { setUsageError(latest.error); });
  void reread([api.onProxyStatus], api.proxyStatus, setProxyStatus);
  void reread([api.onActivityImport], api.activityImportState, setActivityImport);
  void reread([api.onArchiveMigration], api.archiveMigrationState, setArchiveMigration);
  void reread([api.onActivityCompaction], api.activityCompactionState, setActivityCompaction);
  void reread([api.onPriceCatalog], api.priceCatalog, applyPriceCatalog);
  void reread([], api.usageHistory, setHistory);
  if (api.detectedEarlyResets) {
    void reread([api.onSnapshot], () => api.detectedEarlyResets().catch(() => null), setDetectedEarlyResets);
  }
  if (api.onEarlyResetDismissals && api.earlyResetDismissals) {
    void reread([api.onEarlyResetDismissals], () => api.earlyResetDismissals().catch(() => []), setEarlyResetDismissals);
  }
  void reread([], api.usageWindowSummaries, setWindowSummaries);
  void reread([], api.usageObservedSpans, setObservedSpans);
  void rereadLogs();
}

export async function initStore(): Promise<void> {
  setStoreStartup({ status: 'loading' });
  reloadActivity = undefined;
  try {
    // Main can send navigation events before the startup reads finish.
    api.onOpenSettings((s) => (SETTINGS_SECTIONS as readonly string[]).includes(s) ? openSettings(s as SettingsSection) : setPage('settings'));
    api.onOpenProxy(() => setPage('proxy'));
    // The startup failure view has a title bar too.
    api.onMaximized(setMaximized);
    // Register before reading so an event during startup or retry wins over the read.
    api.onPriceCatalog((state) => { receivedCatalogEvent = true; applyPriceCatalog(state); reloadActivity?.(); });
    api.onActivityImport((state) => { receivedImportEvent = true; setActivityImport(state); });
    api.onArchiveMigration((state) => { receivedMigrationEvent = true; setArchiveMigration(state); });
    api.onActivityCompaction((state) => { receivedCompactionEvent = true; setActivityCompaction(state); });
    api.onResync(resync);
    api.onSnapshot((next) => {
      receivedSnapshotEvent = true;
      setSnapshot(next);
      setUsageError(null);
      if (api.detectedEarlyResets) void api.detectedEarlyResets().then(setDetectedEarlyResets).catch(() => undefined);
    });
    api.onUsageError((error) => { receivedUsageErrorEvent = true; setUsageError(error); });
    api.onProxyStatus((status) => { receivedStatusEvent = true; setProxyStatus(status); });
    stopProxyLog?.();
    stopProxyLog = api.onProxyLog(enqueueProxyLog);
    api.onTaskbarDark((dark) => { receivedTaskbarEvent = true; setTaskbarDark(dark); });
    api.onSettings((s) => { receivedSettingsEvent = true; receiveSettings(s); });
    api.onEarlyResetDismissals?.((list) => { receivedDismissalEvent = true; setEarlyResetDismissals(list); });
    await runStartup();
  } catch (err) {
    reportStartupError(err);
  }
}

export async function retryStartup(): Promise<void> {
  if (storeStartup().status !== 'error') return;
  setStoreStartup({ status: 'loading' });
  await runStartup().catch(reportStartupError);
}

async function runStartup(): Promise<void> {
  missedDuringStartup = false;
  // Each attempt reads again, so only events from here on are newer.
  receivedCatalogEvent = receivedImportEvent = receivedMigrationEvent = receivedCompactionEvent = false;
  receivedDismissalEvent = false;
  receivedSnapshotEvent = receivedUsageErrorEvent = receivedStatusEvent = receivedTaskbarEvent = receivedSettingsEvent = false;
  const [initialImport, initialMigration, initialCompaction, initialCatalog] = await Promise.all([
    api.activityImportState(), api.archiveMigrationState(), api.activityCompactionState(), api.priceCatalog(),
  ]);
  const [s, latest, status, hist, summaries, spans, logLines, dark, dismissals, detected] = await Promise.all([
    api.getSettings(), api.usageLatest(), api.proxyStatus(), api.usageHistory(), api.usageWindowSummaries(), api.usageObservedSpans(), api.proxyLogs(), api.taskbarDark(),
    api.earlyResetDismissals ? api.earlyResetDismissals().catch(() => [] as EarlyResetDismissal[]) : Promise.resolve([] as EarlyResetDismissal[]),
    api.detectedEarlyResets ? api.detectedEarlyResets().catch(() => null) : Promise.resolve(null),
  ]);
  if (!receivedCatalogEvent) applyPriceCatalog(initialCatalog);
  if (!receivedImportEvent) setActivityImport(initialImport);
  if (!receivedMigrationEvent) setArchiveMigration(initialMigration);
  if (!receivedCompactionEvent) setActivityCompaction(initialCompaction);
  if (!receivedTaskbarEvent) setTaskbarDark(dark);
  if (!receivedSettingsEvent) setSettingsSignal(s);
  if (!receivedSnapshotEvent) setSnapshot(latest.snapshot);
  if (!receivedSnapshotEvent && !receivedUsageErrorEvent) setUsageError(latest.error);
  if (!receivedStatusEvent) setProxyStatus(status);
  setHistory(hist);
  if (!receivedDismissalEvent) setEarlyResetDismissals(dismissals);
  if (!receivedSnapshotEvent) setDetectedEarlyResets(detected);
  setWindowSummaries(summaries);
  setObservedSpans(spans);
  mergeStartupLogs(logLines);
  reloadActivity = bucketStore.reload;
  bucketStore.start();
  if (typeof document !== 'undefined' && visibilityDocument !== document) {
    visibilityDocument?.removeEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('visibilitychange', onVisibilityChange);
    visibilityDocument = document;
  }

  api.onActivity(() => { setLiveActivityVersion((version) => version + 1); });

  tickEachMinute();
  setInterval(() => {
    void api.usageHistory().then(setHistory);
    if (api.detectedEarlyResets) void api.detectedEarlyResets().then(setDetectedEarlyResets).catch(() => undefined);
    void api.usageWindowSummaries().then(setWindowSummaries);
    void api.usageObservedSpans().then(setObservedSpans);
  }, HISTORY_REFRESH_MS);
  prefersDark.addEventListener('change', () => applyTheme(settings().general.theme));
  setStoreStartup({ status: 'ready' });
  if (missedDuringStartup) resync();
}

/** Re-aims at the next minute from the wall clock each time, so ticks never drift off it. */
function tickEachMinute(): void {
  setTimeout(() => {
    const nextNow = Date.now();
    setNow(nextNow);
    bucketStore.tick(nextNow);
    tickEachMinute();
  }, msToNextMinute(Date.now()));
}

export { applyTheme };
