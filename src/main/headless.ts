import path from 'node:path';
import { EVENTS } from '@shared/ipcChannels';
import { acquireHeadlessLock, HeadlessProfileInUseError } from './headlessLock';
import { createHeadlessUpdater } from './headlessUpdater';
import { createNodeRuntime } from './nodeRuntime';
import { setHostRuntime } from './runtime';
import type { WebEndpoint } from './webAddresses';
import { DEFAULT_WEB_HOST, createWebServer, webPort } from './webServer';

async function main(): Promise<void> {
  const appRoot = path.resolve(import.meta.dirname, '../..');
  const runtime = createNodeRuntime({ appPath: appRoot });
  setHostRuntime(runtime);

  const [
    { setHourCycle },
    { systemHourCycle },
    { activityStorage, appPaths },
    { ensureWebAccessToken, getSecrets, getSettings, loadSecrets, onSettingsChange, readWebAccessToken, rotateWebAccessToken, saveWebLink, setRemoteInstances },
    { createCoreServices },
    { createRpcHandlers },
    { linkCodeText, loginUrlText, savePairing, saveWebEndpoint },
    { clearLoginCodes, redeemLoginCode },
    { remoteHandlers, webAccessHandlers, webInstance },
    { fromPrivateNetwork, webAddresses },
    { unattendedUi },
    { openWebLan, runWebDiscovery },
    { desktopMachineName },
    { createHeadlessLinks },
    { pinnedFetch, readPin },
    { createPairingHost },
    { attachEarlyResetSync },
  ] = await Promise.all([
    import('@shared/timeFormat'),
    import('./hourCycle'),
    import('./paths'),
    import('./settingsStore'),
    import('./coreServices'),
    import('./rpcHandlers'),
    import('./headlessAccess'),
    import('./webLoginCodes'),
    import('./webAccessHandlers'),
    import('./webAddresses'),
    import('./unattendedUi'),
    import('./webLan'),
    import('./mobilePairing'),
    import('./headlessLinks'),
    import('./pinnedFetch'),
    import('./webPairing'),
    import('./earlyResetStore'),
  ]);

  const host = runtime.cliSwitch('host') ?? process.env.SPILLWAY_WEB_HOST?.trim() ?? DEFAULT_WEB_HOST;
  const port = webPort(runtime.cliSwitch('port') ?? process.env.SPILLWAY_WEB_PORT);
  // Takes no lock: it runs beside the daemon, and must not block one that is starting.
  if (runtime.hasCliSwitch('login-url')) {
    process.stdout.write(`${await loginUrlText({ host, port })}\n`);
    return;
  }

  if (runtime.hasCliSwitch('link-code')) {
    process.stderr.write('On the other computer, open Settings → Instances and select Link beside this one. Waiting…\n');
    process.stdout.write(`${await linkCodeText()}\n`);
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

  let endpoint: WebEndpoint = { host, port };
  let lanError: string | null = null;
  let discovery: ReturnType<typeof runWebDiscovery> | null = null;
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
      pairing.end();
      links.dispose();
      try {
        await Promise.all([server.close(), discovery?.close()]);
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

  const accessSource = { server: () => server, addresses: () => webAddresses(endpoint), lanError: () => lanError };
  // The access token and a full sign-in code open a browser session, and with it every link here. Other Spillways get neither.
  const linkOnlyAccess = webAccessHandlers(accessSource, true);
  const links = createHeadlessLinks({
    store: { list: () => getSecrets().remoteInstances ?? [], save: setRemoteInstances },
    fetch: (url, init, pin) => (pin === undefined ? runtime.fetch(url, init) : pinnedFetch(url, init, pin)),
    machineName: desktopMachineName,
    instanceId: () => getSecrets().webInstanceId,
    self: { name: desktopMachineName(), invite: async () => linkOnlyAccess.webInvite(), accept: null },
    readPin,
    searchNearby: () => discovery?.searchAgain(),
    dismissPairing: () => pairing.end(),
  });
  const pairing = createPairingHost({
    pin: () => endpoint.lan?.pin ?? null,
    invite: async () => linkOnlyAccess.webInvite(),
    show(request) { links.setPairing(request); savePairing(request); },
  });
  // One left behind by a daemon that was killed.
  savePairing(null);

  const handlers = createRpcHandlers({
    ...unattendedUi('in headless mode'),
    updateStatus: () => updater.status(),
    checkForUpdates: () => updater.check(),
    downloadUpdate: () => updater.download(),
    installUpdate: () => updater.quitAndInstall(),
    acceptInvite: (invite) => links.accept(invite, { introduced: true }).then(() => undefined),
    ...webAccessHandlers(accessSource),
  });
  const forRemote = remoteHandlers(handlers);

  server = createWebServer({
    host,
    port,
    staticDir,
    handlers: forRemote,
    linkHandlers: { ...forRemote, ...linkOnlyAccess },
    openView: links.openView,
    getAccessToken: () => getSecrets().webAccessToken ?? initialToken,
    links: { list: () => getSecrets().webLinks ?? [], save: saveWebLink },
    redeemLoginCode: (code, use) => redeemLoginCode(appPaths.webLoginCodesDir, code, use),
    pairing: { ...pairing, accepts: fromPrivateNetwork },
    instance: () => webInstance(true, endpoint.lan),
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

  /** Lets Spillways on the local network find this one and link to it, encrypted. The rest works without it. */
  async function openLan(): Promise<void> {
    try {
      const lan = await openWebLan(server, port);
      endpoint = { ...endpoint, lan };
      saveWebEndpoint(endpoint);
      console.log(`[headless] listening on the local network, port ${lan.port}, certificate ${lan.pin}`);
      if (quitting) return;
      discovery = runWebDiscovery({ browse: true, advertise: { ...lan, name: desktopMachineName() } }, (found, problem) => {
        lanError = problem;
        links.setNearby(found, problem);
      });
    } catch (err) {
      lanError = err instanceof Error ? err.message : String(err);
      console.error('[headless] local network:', err);
    }
  }

  const bound = await server.start();
  endpoint = bound;
  saveWebEndpoint(bound);
  core.wire();
  attachEarlyResetSync(links);
  core.start();
  updater.setAutoCheck(getSettings().updates.autoCheck);
  core.startProxyIfConfigured();
  links.start();
  console.log(`[headless] listening on http://${bound.host}:${bound.port}`);
  if (!runtime.hasCliSwitch('no-discoverable') && process.env.SPILLWAY_DISCOVERABLE?.trim() !== '0') await openLan();

  process.once('SIGINT', () => { void shutdown('SIGINT', true); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM', true); });
}

void main().catch((err) => {
  console.error('[headless] fatal startup error:', err);
  process.exit(1);
});
