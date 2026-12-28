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
      { installAppMenu },
      { createCoreServices },
      { registerIpc, requestedStorageDestination },
      { remoteSession, showLocalAndSend },
      { startDevControl, stopDevControl },
      { stopDiagnosticExport },
      { invalidateEval },
      { proxy },
      { destroyTrays, startTrays, taskbarDark },
      { updates },
      { startUpdateInstaller },
      { createMainWindow, isQuitting, mainWindow, markQuitting, onRendererCrashCap, showMainWindow, syncWindowBackground },
      { notify, noticeOverlay, startNotices },
      { webService },
      { linkInstanceForPhone },
      { attachEarlyResetSync },
    ] = await Promise.all([
      import('./appMenu'),
      import('./coreServices'),
      import('./ipc'),
      import('./remoteService'),
      import('./devControl'),
      import('./diagnosticService'),
      import('./evalService'),
      import('./proxySupervisor'),
      import('./tray'),
      import('./updater'),
      import('./updateInstaller'),
      import('./window'),
      import('./notifier'),
      import('./webService'),
      import('./instanceLinks'),
      import('./earlyResetStore'),
    ]);
    if (earlyQuit) return;
    finishSplashStep('app');

    // While a linked instance is shown, its events replace this app's own (remoteSession.ts).
    const send = (channel: string, payload: unknown) => { if (remoteSession.passesLocalEvent(channel)) mainWindow()?.webContents.send(channel, payload); };
    const openSettingsSection = (section: string) => showLocalAndSend(EVENTS.onOpenSettings, section);

    // Linked Spillways showing this app follow it whichever instance its own window shows.
    const emit = (channel: string, payload: unknown) => { send(channel, payload); webService.broadcast(channel, payload); };

    const core = createCoreServices({
      emitEvent: emit,
      linkFromPhone: linkInstanceForPhone,
      isQuitting,
      onUsageNotice: notify,
      onCaptureAlert: (alert) => {
        const title = alert.kind === 'error' ? 'Request capture sync failed' : 'Request capture is catching up';
        const body = alert.kind === 'error'
          ? alert.message
          : `Capture ingest has been catching up since ${alert.message}. Bodies will appear once caught up.`;
        notify(spillwayNotice('captureIssue', { target: 'capture', title, body, short: title }));
      },
      onProxyCrashed: (code) => {
        if (getSettings().notifications.proxyCrashed) {
          notify(spillwayNotice('proxyStopped', { target: 'proxy', title: 'Proxy stopped unexpectedly', body: `Exit code ${code ?? 'unknown'}`, short: 'Proxy stopped' }));
        }
      },
      onClientDriftWarn: (id) => {
        const name = id === 'managed-policy' ? 'Claude Code managed policy' : id === 'claude' ? 'Claude Code' : 'Codex';
        notify(spillwayNotice('clientDrift', { target: 'proxy', title: 'Client proxy settings changed',
          body: `${name} is no longer configured for the current Spillway proxy. Open Proxy to review.`, short: `${name} changed` }));
      },
    });

    function applyLoginItem(): void {
      if (!app.isPackaged || app.commandLine.hasSwitch('user-data-dir')) return;
      const g = getSettings().general;
      if (process.platform === 'linux') return setLinuxLoginItem(g.launchAtLogin, g.startMinimized);
      // Login-item args are Windows-only; macOS detects a login launch with wasOpenedAtLogin instead.
      app.setLoginItemSettings(isMac ? { openAtLogin: g.launchAtLogin } : { openAtLogin: g.launchAtLogin, args: g.startMinimized ? [HIDDEN_ARG] : [] });
    }

    function wireEvents(): void {
      core.wire();
      attachEarlyResetSync(remoteSession);
      onRendererCrashCap(() => notify(spillwayNotice('windowCrashed', {
        target: 'window',
        title: `${APP_NAME} window crashed`,
        body: 'It kept crashing, so automatic reloads stopped. Click to reload it.',
        short: 'Window crashed',
      })));
      updates.on('status', (s) => emit(EVENTS.onUpdateStatus, s));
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
        if (next.general.launchAtLogin !== prev.general.launchAtLogin || next.general.startMinimized !== prev.general.startMinimized) applyLoginItem();
        if (next.general.theme !== prev.general.theme) syncWindowBackground();
        if (next.updates.autoCheck !== prev.updates.autoCheck) updates.setAutoCheck(next.updates.autoCheck);
        if (next.updates.channel !== prev.updates.channel) void updates.check();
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
      stopDevControl();
      remoteSession.dispose();
      // Writes the renderer's saved view state (localStorage) to disk before exit.
      session.defaultSession.flushStorageData();
      const { drained } = await core.shutdown({
        allowHandoff: consumeProxyHandoffIntent() && !requestedStorageDestination(),
        beforeDrain: invalidateEval,
        extraClosing: [stopDiagnosticExport(), webService.stop()],
      });
      const destination = requestedStorageDestination();
      if (!destination) return;
      try {
        if (!drained || proxy.getStatus().pid !== null) {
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
    core.start();
    webService.start();
    if (!app.isPackaged) void startDevControl().catch((error) => console.error('[dev-control] startup failed:', error));
    applyLoginItem();
    startTrays();
    startNotices();
    startUpdateInstaller();
    updates.setAutoCheck(getSettings().updates.autoCheck);
    finishSplashStep('services');

    showMain = showMainWindow;
    bindBootSplash({ mainWindow, revealMainWindow: showMainWindow });
    core.startProxyIfConfigured();
    if (keepHiddenAtBoot()) app.dock?.hide();
    createMainWindow(false, { onReadyToShow: markMainWindowReady, onFirstShow: markMainWindowShown });
  });
}
