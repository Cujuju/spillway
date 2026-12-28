import type { NoticeInput } from '@cujuju/electron-notices';
import { EVENTS } from '@shared/ipcChannels';
import { activityLog, applyCatalogPrices, priceCatalog, stopActivityReprice } from './activityService';
import { drainActivity, QUIT_DEADLINE_MS, settleWithin } from './activityShutdown';
import { activity } from './activityStream';
import { startAgentApiService, stopAgentApiService } from './agentApiService';
import { archiveSync } from './archiveSync';
import { canaryService } from './canaryService';
import { cancelClickHouse, clickhouseUploader } from './clickhouseService';
import { startClientDrift, stopClientDrift } from './clientDriftService';
import { stopHistory, updateHistoryPrices } from './historyService';
import { history } from './historyStore';
import type { LinkFromPhone } from './mobileServer';
import { restoreMobileAccess, stopMobileAccess } from './mobileService';
import { earlyResets } from './earlyResetStore';
import { emailAccountMap, planAccounts } from './planAccounts';
import { syncPreferredAccounts } from './preferredAccounts';
import { proxy } from './proxySupervisor';
import { getSettings, onSettingsChange, onWebAccessChange } from './settingsStore';
import { thinkingTestRunner } from './thinkingTestService';
import { exportUsage } from './usageExport';
import { usage } from './usagePoller';
import { windowStarter } from './windowStarter';

export interface CoreServicesOptions {
  emitEvent: (channel: string, payload: unknown) => void;
  isQuitting?: () => boolean;
  /** Links another Spillway for a paired phone; headless holds no links. */
  linkFromPhone?: LinkFromPhone;
  onUsageNotice?: (notice: NoticeInput) => void;
  onCaptureAlert?: (alert: { kind: 'error' | 'lag'; message: string }) => void;
  onProxyCrashed?: (code: number | null) => void;
  onClientDriftWarn?: (id: string) => void;
}

export interface CoreShutdownOptions {
  allowHandoff?: boolean;
  beforeDrain?: () => void;
  extraClosing?: Promise<unknown>[];
}

export interface CoreServices {
  wire(): void;
  start(): void;
  startProxyIfConfigured(): void;
  shutdown(options?: CoreShutdownOptions): Promise<{ drained: boolean; timedOut: boolean }>;
}

/** Wires, starts, and drains Spillway's non-UI backend services with an injected event sink. */
export function createCoreServices(options: CoreServicesOptions): CoreServices {
  const { emitEvent, onUsageNotice, onCaptureAlert, onProxyCrashed, onClientDriftWarn } = options;
  const isQuitting = options.isQuitting ?? (() => false);

  function wire(): void {
    let lastAccountMap = '';
    let latestAccounts: Record<string, string> | null = null;
    let latestLinks: ReturnType<typeof planAccounts> | undefined;
    let resyncAccounts = false;
    const syncAccountMap = (map: Record<string, string>, links?: ReturnType<typeof planAccounts>) => {
      void activityLog.call('setAccountMap', map, links).catch((error) => console.error('[activity] account map sync failed:', error));
    };

    usage.on('snapshot', (s) => {
      emitEvent(EVENTS.onSnapshot, s);
      const links = planAccounts(s.credentials);
      const map = emailAccountMap(s.credentials, links);
      const next = JSON.stringify([map, links]);
      if (next !== lastAccountMap) {
        lastAccountMap = next;
        latestAccounts = map;
        latestLinks = links;
        resyncAccounts = false;
        syncAccountMap(map, links);
      }
    });
    activityLog.on('failure', () => { resyncAccounts = true; });
    // Snapshots follow history.add, so the newest sample is already stored.
    usage.on('snapshot', () => exportUsage(false));
    usage.on('error', (m) => emitEvent(EVENTS.onUsageError, m));
    if (onUsageNotice) usage.on('notice', onUsageNotice);
    windowStarter.attach();
    canaryService.on('change', (s) => emitEvent(EVENTS.onCanaryChange, s));
    void canaryService.attach().catch((error) => console.error('[canary] startup failed:', error));
    proxy.on('status', (s) => {
      emitEvent(EVENTS.onProxyStatus, s);
      if (s.state !== 'running') archiveSync.stop();
      if (s.state !== 'running' && !isQuitting()) void activity.stop();
    });
    activityLog.on('reset', () => {
      if (resyncAccounts && latestAccounts) {
        resyncAccounts = false;
        syncAccountMap(latestAccounts, latestLinks);
      }
      emitEvent(EVENTS.onActivityReset, undefined);
    });
    priceCatalog.on('change', (prices) => {
      emitEvent(EVENTS.onPriceCatalog, { prices, info: priceCatalog.info() });
      updateHistoryPrices(prices);
      void applyCatalogPrices(prices).catch((error) => console.error('[prices] catalog not applied to activity:', error));
    });
    activityLog.on('progress', (state) => emitEvent(EVENTS.onActivityImport, state));
    activityLog.on('migration', (state) => emitEvent(EVENTS.onArchiveMigration, state));
    activityLog.on('compaction-state', (state) => emitEvent(EVENTS.onActivityCompaction, state));
    activityLog.on('buckets', (delta) => emitEvent(EVENTS.onActivityBuckets, delta));
    activity.on('reset', () => emitEvent(EVENTS.onActivityReset, undefined));
    activity.on('event', (e) => emitEvent(EVENTS.onActivity, e));
    proxy.on('log', (l) => emitEvent(EVENTS.onProxyLog, l));
    proxy.on('ready', (adoptedLastEventId?: string | null) => {
      activity.setLastEventId(adoptedLastEventId ?? null);
      void archiveSync.start();
      activity.start();
      void syncPreferredAccounts().finally(() => usage.start());
    });
    archiveSync.on('alert', (alert: { kind: 'error' | 'lag'; message: string }) => {
      onCaptureAlert?.(alert);
    });
    proxy.on('crashed', (code) => {
      usage.stop();
      archiveSync.stop();
      onProxyCrashed?.(code);
    });
    onWebAccessChange(() => emitEvent(EVENTS.onWebAccessChanged, undefined));
    earlyResets.onChange((dismissals) => emitEvent(EVENTS.onEarlyResetDismissals, dismissals));
    onSettingsChange((next, prev) => {
      // The renderer saves whole settings objects, so it must see changes made here (tray account choice).
      emitEvent(EVENTS.onSettings, next);
      if (next.activity.retentionDays !== prev.activity.retentionDays) {
        void activityLog.call('setRetention', next.activity.retentionDays).catch(console.error);
      }
    });
  }

  function start(): void {
    // Before the workers spawn: they take the cached catalog from their config.
    priceCatalog.start();
    activityLog.start();
    void startAgentApiService();
    restoreMobileAccess(options.linkFromPhone);
    clickhouseUploader.start();
    exportUsage(true);
    startClientDrift({
      onChanged: () => emitEvent(EVENTS.onClientSetupChanged, undefined),
      onWarn: onClientDriftWarn,
    });
  }

  function startProxyIfConfigured(): void {
    if (getSettings().proxy.autoStart) void proxy.start();
  }

  async function shutdown(shutdownOptions: CoreShutdownOptions = {}): Promise<{ drained: boolean; timedOut: boolean }> {
    stopAgentApiService();
    stopClientDrift();
    usage.stop();
    try { history.flush(); } catch (error) { console.error('[history] could not save:', error); }
    shutdownOptions.beforeDrain?.();
    archiveSync.stop();
    const handoff = Boolean(shutdownOptions.allowHandoff) && !proxy.attached;
    const normalDrain = () => drainActivity(() => proxy.stop(), (drain) => activity.stop(drain && !proxy.attached), activityLog);
    const stopOrHandoff = async () => {
      if (!handoff) return normalDrain();
      let ranDrain = false;
      const result = await proxy.handoff(async () => {
        ranDrain = true;
        const drained = await drainActivity(() => Promise.resolve(), () => activity.stop(false), activityLog);
        return { drained, lastEventId: activity.getLastEventId() };
      });
      return ranDrain ? result.drained : normalDrain();
    };
    const closing = Promise.allSettled([
      thinkingTestRunner.clear()
        .then(() => { stopHistory(); priceCatalog.stop(); return stopActivityReprice(); })
        .then(() => cancelClickHouse(true))
        .catch(console.error)
        .then(stopOrHandoff),
      stopMobileAccess(),
      ...(shutdownOptions.extraClosing ?? []),
    ]);
    const results = await settleWithin(closing, QUIT_DEADLINE_MS);
    if (!results) console.error('[quit] Shutdown deadline reached; exiting before every step finished.');
    for (const result of results ?? []) if (result.status === 'rejected') console.error(result.reason);
    const first = results?.[0];
    return {
      drained: first?.status === 'fulfilled' && Boolean(first.value),
      timedOut: !results,
    };
  }

  return { wire, start, startProxyIfConfigured, shutdown };
}
