import './identity';
import { setHourCycle } from '@shared/timeFormat';
import { systemHourCycle } from './hourCycle';
import { spillwayNotice } from '@shared/notice';
import { app, dialog, nativeTheme, session } from 'electron';
import { hasTransferSwitch, runTransferMode } from './dataTransfer';
import { APP_ID, APP_NAME, IS_DEV_BUILD } from '@shared/app';
import { EVENTS } from '@shared/ipcChannels';
import { minuteToClock } from '@shared/windowStartSettings';
import { history } from './historyStore';
import { getSettings, loadSecrets, onSettingsChange } from './settingsStore';
import { HIDDEN_ARG, setLinuxLoginItem } from './linuxLoginItem';
import { promptSecretsRecovery } from './secretsRecovery';
import { confirmsSystemQuit, consumeProxyHandoffIntent, requestQuit } from './quit';
import { watchQuitEvents } from './quitReason';
import { activityStorage } from './paths';
import { startCrashDumps } from './crashDumps';
import { configureDevCdp } from './devCdp';
import { watchChildProcesses } from './childProcesses';
import {
  bindBootSplash, closeSplashWindow, createSplashWindow, finishSplashStep,
  isBootHandoffPending, keepHiddenAtBoot, markMainWindowReady, markMainWindowShown, requestShowAfterBoot, whenBootHandoffSettled,
} from './bootSplash';

if (hasTransferSwitch()) void runTransferMode();
else startNormalApp();

function startNormalApp(): void {
  startCrashDumps();
  const isMac = process.platform === 'darwin';
  // Dev loads package.json, which has no version; packaged builds carry it (electron-builder.ts).
  if (!app.isPackaged) app.setVersion(__APP_VERSION__);

  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  configureDevCdp({ isPackaged: app.isPackaged, isDevBuild: IS_DEV_BUILD, commandLine: app.commandLine });
  // Windows groups notifications and taskbar entries by this id.
  if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

  let showMain: (() => void) | null = null;
  let earlyQuit = false;
  const reveal = () => {
    if (isBootHandoffPending() || !showMain) requestShowAfterBoot();
    else showMain();
  };
  app.on('second-instance', reveal);
  // macOS: clicking the Dock icon reopens the window.
  app.on('activate', reveal);
  // Closing the last window keeps running only when close-to-tray is on; window.ts handles the quit.
  app.on('window-all-closed', () => undefined);
  watchChildProcesses();
  // Before full shutdown hooks register, a quit ends boot immediately and closes the splash.
  const onEarlyQuit = () => {
    earlyQuit = true;
    closeSplashWindow();
  };
  app.on('before-quit', onEarlyQuit);

  /** A login launch with "Start minimized" on goes straight to the tray. */
  function launchedHidden(): boolean {
    if (isMac) return app.isPackaged && getSettings().general.startMinimized && app.getLoginItemSettings().wasOpenedAtLogin;
    return process.argv.includes(HIDDEN_ARG);
  }

  void app.whenReady().then(async () => {
    createSplashWindow({ hidden: launchedHidden() });

    const [
      { activityLog, applyCatalogPrices, priceCatalog, stopActivityReprice },
      { installAppMenu },
      { activity },
      { archiveSync },
      { clickhouseUploader, cancelClickHouse },
      { stopHistory, updateHistoryPrices },
      { exportUsage },
      { emailAccountMap, planAccounts },
      { drainActivity, QUIT_DEADLINE_MS, settleWithin },
      { registerIpc, requestedStorageDestination },
      { restoreMobileAccess, stopMobileAccess },
      { startAgentApiService, stopAgentApiService },
      { startDevControl, stopDevControl },
      { stopDiagnosticExport },
      { invalidateEval },
      { thinkingTestRunner },
      { startClientDrift },
      { syncPreferredAccounts },
      { proxy },
      { destroyTrays, startTrays, taskbarDark },
      { updates },
      { startUpdateInstaller },
      { usage },
      { canaryService },
      { windowStarter },
      { createMainWindow, isQuitting, mainWindow, markQuitting, onRendererCrashCap, showMainWindow, showWindowAndSend, syncWindowBackground },
      { notify, noticeOverlay, startNotices },
    ] = await Promise.all([
      import('./activityService'),
      import('./appMenu'),
      import('./activityStream'),
      import('./archiveSync'),
      import('./clickhouseService'),
      import('./historyService'),
      import('./usageExport'),
      import('./planAccounts'),
      import('./activityShutdown'),
      import('./ipc'),
      import('./mobileService'),
      import('./agentApiService'),
      import('./devControl'),
      import('./diagnosticService'),
      import('./evalService'),
      import('./thinkingTestService'),
      import('./clientDriftService'),
      import('./preferredAccounts'),
      import('./proxySupervisor'),
      import('./tray'),
      import('./updater'),
      import('./updateInstaller'),
      import('./usagePoller'),
      import('./canaryService'),
      import('./windowStarter'),
      import('./window'),
      import('./notifier'),
    ]);
    if (earlyQuit) return;
    finishSplashStep('app');

    const send = (channel: string, payload: unknown) => mainWindow()?.webContents.send(channel, payload);
    const openSettingsSection = (section: string) => showWindowAndSend(EVENTS.onOpenSettings, section);

    function applyLoginItem(): void {
      if (!app.isPackaged || app.commandLine.hasSwitch('user-data-dir')) return;
      const g = getSettings().general;
      if (process.platform === 'linux') return setLinuxLoginItem(g.launchAtLogin, g.startMinimized);
      // Login-item args are Windows-only; macOS detects a login launch with wasOpenedAtLogin instead.
      app.setLoginItemSettings(isMac ? { openAtLogin: g.launchAtLogin } : { openAtLogin: g.launchAtLogin, args: g.startMinimized ? [HIDDEN_ARG] : [] });
    }

    function wireEvents(): void {
      onRendererCrashCap(() => notify(spillwayNotice('windowCrashed', {
        target: 'window',
        title: `${APP_NAME} window crashed`,
        body: 'It kept crashing, so automatic reloads stopped. Click to reload it.',
        short: 'Window crashed',
      })));
      let lastAccountMap = '';
      let latestAccounts: Record<string, string> | null = null;
      let latestLinks: ReturnType<typeof planAccounts> | undefined;
      let resyncAccounts = false;
      const syncAccountMap = (map: Record<string, string>, links?: ReturnType<typeof planAccounts>) => {
        void activityLog.call('setAccountMap', map, links).catch((error) => console.error('[activity] account map sync failed:', error));
      };
      usage.on('snapshot', (s) => {
        send(EVENTS.onSnapshot, s);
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
      usage.on('error', (m) => send(EVENTS.onUsageError, m));
      windowStarter.attach();
      canaryService.on('change', (s) => send(EVENTS.onCanaryChange, s));
      void canaryService.attach().catch((error) => console.error('[canary] startup failed:', error));
      proxy.on('status', (s) => {
        send(EVENTS.onProxyStatus, s);
        if (s.state !== 'running') archiveSync.stop();
        if (s.state !== 'running' && !isQuitting()) void activity.stop();
      });
      activityLog.on('reset', () => {
        if (resyncAccounts && latestAccounts) {
          resyncAccounts = false;
          syncAccountMap(latestAccounts, latestLinks);
        }
        send(EVENTS.onActivityReset, undefined);
      });
      priceCatalog.on('change', (prices) => {
        send(EVENTS.onPriceCatalog, { prices, info: priceCatalog.info() });
        updateHistoryPrices(prices);
        void applyCatalogPrices(prices).catch((error) => console.error('[prices] catalog not applied to activity:', error));
      });
      activityLog.on('progress', (state) => send(EVENTS.onActivityImport, state));
      activityLog.on('migration', (state) => send(EVENTS.onArchiveMigration, state));
      activityLog.on('compaction-state', (state) => send(EVENTS.onActivityCompaction, state));
      activityLog.on('buckets', (delta) => send(EVENTS.onActivityBuckets, delta));
      activity.on('reset', () => send(EVENTS.onActivityReset, undefined));
      activity.on('event', (e) => send(EVENTS.onActivity, e));
      proxy.on('log', (l) => send(EVENTS.onProxyLog, l));
      proxy.on('ready', (adoptedLastEventId?: string | null) => {
        activity.setLastEventId(adoptedLastEventId ?? null);
        void archiveSync.start();
        activity.start();
        void syncPreferredAccounts().finally(() => usage.start());
      });
      archiveSync.on('alert', (alert: { kind: 'error' | 'lag'; message: string }) => {
        const title = alert.kind === 'error' ? 'Request capture sync failed' : 'Request capture is catching up';
        const body = alert.kind === 'error'
          ? alert.message
          : `Capture ingest has been catching up since ${alert.message}. Bodies will appear once caught up.`;
        notify(spillwayNotice('captureIssue', { target: 'capture', title, body, short: title }));
      });
      proxy.on('crashed', (code) => {
        usage.stop();
        archiveSync.stop();
        if (getSettings().notifications.proxyCrashed) {
          notify(spillwayNotice('proxyStopped', { target: 'proxy', title: 'Proxy stopped unexpectedly', body: `Exit code ${code ?? 'unknown'}`, short: 'Proxy stopped' }));
        }
      });
      updates.on('status', (s) => send(EVENTS.onUpdateStatus, s));
      updates.on('found', (version) => {
        const { autoInstall, installMinute } = getSettings().updates;
        const time = minuteToClock(installMinute);
        const bodies = {
          off: `${APP_NAME} ${version} is ready to download in Settings → Updates.`,
          now: `${APP_NAME} ${version} is downloading and installs when it is ready.`,
          scheduled: `${APP_NAME} ${version} is downloading and installs at ${time}.`,
          restart: `${APP_NAME} ${version} is downloading and installs the next time ${APP_NAME} quits.`,
        };
        notify(spillwayNotice('updateFound', { target: 'updates', title: 'Update available', body: bodies[autoInstall], short: `${APP_NAME} ${version}` }));
      });
      onSettingsChange((next, prev) => {
        // The renderer saves whole settings objects, so it must see changes made here (tray account choice).
        send(EVENTS.onSettings, next);
        if (next.general.launchAtLogin !== prev.general.launchAtLogin || next.general.startMinimized !== prev.general.startMinimized) applyLoginItem();
        if (next.general.theme !== prev.general.theme) syncWindowBackground();
        if (next.updates.autoCheck !== prev.updates.autoCheck) updates.setAutoCheck(next.updates.autoCheck);
        if (next.updates.channel !== prev.updates.channel) void updates.check();
        if (next.activity.retentionDays !== prev.activity.retentionDays) void activityLog.call('setRetention', next.activity.retentionDays).catch(console.error);
      });
      // 'system' theme follows the OS light/dark switch.
      nativeTheme.on('updated', () => {
        syncWindowBackground();
        send(EVENTS.onTaskbarDark, taskbarDark());
      });
    }

    app.off('before-quit', onEarlyQuit);
    /** Set once the drain below finishes; only then may a quit exit the process. */
    let shutdownDone = false;
    app.on('before-quit', (e) => {
      if (shutdownDone) return;
      // Stop or hand off the proxy gracefully before the process exits; a repeated quit waits for it too.
      e.preventDefault();
      if (isQuitting()) return;
      if (confirmsSystemQuit()) return void requestQuit();
      markQuitting();
      // Async so a throw in any step still reaches app.quit() below.
      void shutDown().catch(console.error).finally(() => {
        destroyTrays();
        noticeOverlay.destroy();
        shutdownDone = true;
        app.quit();
      });
    });

    async function shutDown(): Promise<void> {
      closeSplashWindow();
      stopAgentApiService();
      stopDevControl();
      // Writes the renderer's saved view state (localStorage) to disk before exit.
      session.defaultSession.flushStorageData();
      usage.stop();
      try { history.flush(); } catch (error) { console.error('[history] could not save:', error); }
      invalidateEval();
      archiveSync.stop();
      const handoff = consumeProxyHandoffIntent() && !requestedStorageDestination() && !proxy.attached;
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
        thinkingTestRunner.clear().then(() => { stopHistory(); priceCatalog.stop(); return stopActivityReprice(); }).then(() => cancelClickHouse(true)).catch(console.error).then(stopOrHandoff),
        stopDiagnosticExport(),
        stopMobileAccess(),
      ]);
      const results = await settleWithin(closing, QUIT_DEADLINE_MS);
      if (!results) console.error('[quit] Shutdown deadline reached; exiting before every step finished.');
      for (const result of results ?? []) if (result.status === 'rejected') console.error(result.reason);
      const destination = requestedStorageDestination();
      if (!destination) return;
      const drained = results?.[0];
      try {
        if (drained?.status !== 'fulfilled' || !drained.value || proxy.getStatus().pid !== null) {
          throw new Error('Spillway could not close the activity database or proxy in time. Try moving the folder again after the restart.');
        }
        history.flush();
        await activityStorage().schedule(destination);
      } catch (error) { dialog.showErrorBox('Spillway could not move activity storage', String(error)); }
    }

    setHourCycle(systemHourCycle());
    let storageWarning: string | undefined;
    try { storageWarning = await activityStorage().initialize(); }
    catch (error) {
      closeSplashWindow();
      dialog.showErrorBox('Spillway could not open activity storage', String(error));
      app.exit(1);
      return;
    }
    if (earlyQuit || isQuitting()) return;
    try {
      await loadSecrets((err) => {
        closeSplashWindow();
        return promptSecretsRecovery(err);
      });
    } catch (err) {
      console.error('[startup] secrets unavailable, quitting:', err);
      closeSplashWindow();
      app.exit(1);
      return;
    }
    if (earlyQuit || isQuitting()) return;
    if (storageWarning) {
      const warning = storageWarning;
      void whenBootHandoffSettled().then(() => {
        if (!isQuitting()) dialog.showErrorBox('Spillway activity storage', warning);
      });
    }
    finishSplashStep('storage');

    watchQuitEvents();
    registerIpc();
    wireEvents();
    installAppMenu(() => openSettingsSection('about'));
    // Before the workers spawn: they take the cached catalog from their config.
    priceCatalog.start();
    activityLog.start();
    void startAgentApiService();
    if (!app.isPackaged) void startDevControl().catch((error) => console.error('[dev-control] startup failed:', error));
    restoreMobileAccess();
    clickhouseUploader.start();
    exportUsage(true);
    applyLoginItem();
    startTrays();
    startClientDrift();
    startNotices();
    startUpdateInstaller();
    updates.setAutoCheck(getSettings().updates.autoCheck);
    finishSplashStep('services');

    showMain = showMainWindow;
    bindBootSplash({ mainWindow, revealMainWindow: showMainWindow });
    if (getSettings().proxy.autoStart) void proxy.start();
    if (keepHiddenAtBoot()) app.dock?.hide();
    createMainWindow(false, { onReadyToShow: markMainWindowReady, onFirstShow: markMainWindowShown });
  });
}
