import path from 'node:path';
import { EVENTS } from '@shared/ipcChannels';
import { acquireHeadlessLock, HeadlessProfileInUseError } from './headlessLock';
import { createHeadlessUpdater } from './headlessUpdater';
import { createNodeRuntime } from './nodeRuntime';
import { setHostRuntime } from './runtime';
import { DEFAULT_WEB_HOST, DEFAULT_WEB_PORT, createWebServer } from './webServer';

const HEADLESS_UNAVAILABLE = (feature: string) => () => {
  throw new Error(`${feature} is not available in headless mode`);
};

function parsePort(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw.trim() === '') return DEFAULT_WEB_PORT;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid web port: ${raw}`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const appRoot = path.resolve(import.meta.dirname, '../..');
  const runtime = createNodeRuntime({ appPath: appRoot });
  setHostRuntime(runtime);

  const [
    { setHourCycle },
    { systemHourCycle },
    { activityStorage, appPaths },
    { ensureWebAccessToken, getSecrets, getSettings, loadSecrets, onSettingsChange, readWebAccessToken, rotateWebAccessToken, saveWebLink },
    { createCoreServices },
    { createRpcHandlers },
    { loginUrlText, saveWebEndpoint, webAccessHandlers },
    { clearLoginCodes, redeemLoginCode },
  ] = await Promise.all([
    import('@shared/timeFormat'),
    import('./hourCycle'),
    import('./paths'),
    import('./settingsStore'),
    import('./coreServices'),
    import('./rpcHandlers'),
    import('./headlessAccess'),
    import('./webLoginCodes'),
  ]);

  const host = runtime.cliSwitch('host') ?? process.env.SPILLWAY_WEB_HOST?.trim() ?? DEFAULT_WEB_HOST;
  const port = parsePort(runtime.cliSwitch('port') ?? process.env.SPILLWAY_WEB_PORT);
  // Takes no lock: it runs beside the daemon, and must not block one that is starting.
  if (runtime.hasCliSwitch('login-url')) {
    process.stdout.write(`${await loginUrlText({ host, port })}\n`);
    return;
  }

  const printToken = runtime.hasCliSwitch('print-token');
  const rotateToken = runtime.hasCliSwitch('rotate-token') && !printToken;
  let releaseLock: () => void;
  try {
    releaseLock = acquireHeadlessLock(appPaths.root);
  } catch (error) {
    if (!printToken || !(error instanceof HeadlessProfileInUseError)) throw error;
    const token = await readWebAccessToken();
    if (!token) throw new Error('The web access token is not ready. Wait for the running daemon to finish starting.');
    process.stdout.write(`${token}\n`);
    return;
  }

  if (printToken || rotateToken) {
    try {
      await loadSecrets();
      const token = rotateToken ? await rotateWebAccessToken() : await ensureWebAccessToken();
      if (rotateToken) clearLoginCodes(appPaths.webLoginCodesDir);
      process.stdout.write(`${token}\n`);
    } finally {
      releaseLock();
    }
    return;
  }

  process.once('exit', releaseLock);
  const hourCycle = systemHourCycle();
  setHourCycle(hourCycle);

  await activityStorage().initialize();
  await loadSecrets();
  const initialToken = await ensureWebAccessToken();

  let endpoint = { host, port };
  const staticDir = path.join(appRoot, 'out', 'renderer');

  let quitting = false;
  let shutdownPromise: Promise<void> | null = null;
  let server: ReturnType<typeof createWebServer>;
  let core: ReturnType<typeof createCoreServices>;

  const shutdown = (reason: string, installOnRestart = false): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    quitting = true;
    shutdownPromise = (async () => {
      console.log(`[headless] shutting down (${reason})`);
      const allowHandoff = await updater.prepareShutdown(installOnRestart).catch((err) => {
        console.error('[headless] could not install update during shutdown:', err);
        return false;
      });
      try {
        await server.close();
      } finally {
        await core.shutdown({ allowHandoff });
      }
    })().catch((err) => {
      console.error('[headless] shutdown error:', err);
    }).finally(() => {
      process.exit(0);
    });
    return shutdownPromise;
  };

  const updater = createHeadlessUpdater({
    publicKey: typeof __UPDATE_PUBLIC_KEY__ === 'string' ? __UPDATE_PUBLIC_KEY__ : '',
    channel: () => getSettings().updates.channel,
    currentVersion: () => runtime.appVersion(),
    updatesDir: appPaths.updatesDir,
    appRoot,
    installSettings: () => getSettings().updates,
    fetch: (url, init) => runtime.fetch(url, init),
    onInstallRestart: () => { void shutdown('update-install'); },
  });

  const handlers = createRpcHandlers({
    pickProxyExecutable: HEADLESS_UNAVAILABLE('File picker'),
    openExternal: async () => undefined,
    openPath: HEADLESS_UNAVAILABLE('Opening local paths'),
    copyText: async () => undefined,
    setLimitTrays: async () => undefined,
    setAppTooltip: async () => undefined,
    taskbarDark: () => true,
    noticePreview: async () => undefined,
    evalImport: HEADLESS_UNAVAILABLE('File picker'),
    evalExportSave: HEADLESS_UNAVAILABLE('Save dialog'),
    archiveExportSave: HEADLESS_UNAVAILABLE('Save dialog'),
    diagnosticPrepare: HEADLESS_UNAVAILABLE('Diagnostic export'),
    diagnosticSave: HEADLESS_UNAVAILABLE('Diagnostic export'),
    diagnosticDiscard: async () => undefined,
    moveActivityStorage: HEADLESS_UNAVAILABLE('Moving activity storage'),
    compactActivityStorage: HEADLESS_UNAVAILABLE('Compacting activity storage'),
    importCredentials: HEADLESS_UNAVAILABLE('File picker'),
    exportCredential: HEADLESS_UNAVAILABLE('Save dialog'),
    updateStatus: () => updater.status(),
    checkForUpdates: () => updater.check(),
    downloadUpdate: () => updater.download(),
    installUpdate: () => updater.quitAndInstall(),
    remoteInstances: () => ({ activeId: null, instances: [] }),
    saveRemoteInstance: HEADLESS_UNAVAILABLE('Linking remote instances'),
    removeRemoteInstance: HEADLESS_UNAVAILABLE('Linking remote instances'),
    testRemoteInstance: HEADLESS_UNAVAILABLE('Linking remote instances'),
    selectRemoteInstance: HEADLESS_UNAVAILABLE('Linking remote instances'),
    ...webAccessHandlers(() => server, () => endpoint),
  });

  server = createWebServer({
    host,
    port,
    staticDir,
    handlers,
    getAccessToken: () => getSecrets().webAccessToken ?? initialToken,
    links: { list: () => getSecrets().webLinks ?? [], save: saveWebLink },
    redeemLoginCode: (code) => redeemLoginCode(appPaths.webLoginCodesDir, code),
    platform: process.platform,
    hourCycle,
    onQuit: () => { void shutdown('quit', true); },
  });

  core = createCoreServices({
    emitEvent: (channel, payload) => server.broadcast(channel, payload),
    isQuitting: () => quitting,
  });

  updater.on('status', (s) => server.broadcast(EVENTS.onUpdateStatus, s));
  onSettingsChange((next, prev) => {
    if (next.updates.autoCheck !== prev.updates.autoCheck) updater.setAutoCheck(next.updates.autoCheck);
    if (next.updates.channel !== prev.updates.channel) void updater.check();
    if (next.updates.autoInstall !== prev.updates.autoInstall || next.updates.installMinute !== prev.updates.installMinute) {
      void updater.syncAutoInstall();
    }
  });

  const bound = await server.start();
  endpoint = bound;
  saveWebEndpoint(bound);
  core.wire();
  core.start();
  updater.setAutoCheck(getSettings().updates.autoCheck);
  core.startProxyIfConfigured();
  console.log(`[headless] listening on http://${bound.host}:${bound.port}`);

  process.once('SIGINT', () => { void shutdown('SIGINT', true); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM', true); });
}

void main().catch((err) => {
  console.error('[headless] fatal startup error:', err);
  process.exit(1);
});
