import path from 'node:path';
import type { UpdateStatus } from '@shared/types';
import { acquireHeadlessLock, HeadlessProfileInUseError } from './headlessLock';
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
    { ensureWebAccessToken, getSecrets, loadSecrets, readWebAccessToken, rotateWebAccessToken },
    { createCoreServices },
    { createRpcHandlers },
  ] = await Promise.all([
    import('@shared/timeFormat'),
    import('./hourCycle'),
    import('./paths'),
    import('./settingsStore'),
    import('./coreServices'),
    import('./rpcHandlers'),
  ]);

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

  const host = runtime.cliSwitch('host') ?? process.env.SPILLWAY_WEB_HOST?.trim() ?? DEFAULT_WEB_HOST;
  const port = parsePort(runtime.cliSwitch('port') ?? process.env.SPILLWAY_WEB_PORT);
  const staticDir = path.join(appRoot, 'out', 'renderer');

  const idleUpdateStatus: UpdateStatus = { state: 'idle' };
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
    updateStatus: () => idleUpdateStatus,
    checkForUpdates: async () => undefined,
    downloadUpdate: async () => undefined,
    installUpdate: async () => undefined,
  });

  let quitting = false;
  let shutdownPromise: Promise<void> | null = null;
  let server: ReturnType<typeof createWebServer>;
  let core: ReturnType<typeof createCoreServices>;

  const shutdown = (reason: string): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    quitting = true;
    shutdownPromise = (async () => {
      console.log(`[headless] shutting down (${reason})`);
      await server.close();
      await core.shutdown();
    })().catch((err) => {
      console.error('[headless] shutdown error:', err);
    }).finally(() => {
      process.exit(0);
    });
    return shutdownPromise;
  };

  server = createWebServer({
    host,
    port,
    staticDir,
    handlers,
    getAccessToken: () => getSecrets().webAccessToken ?? initialToken,
    platform: process.platform,
    hourCycle,
    onQuit: () => { void shutdown('quit'); },
  });

  core = createCoreServices({
    emitEvent: (channel, payload) => server.broadcast(channel, payload),
    isQuitting: () => quitting,
  });

  const bound = await server.start();
  core.wire();
  core.start();
  core.startProxyIfConfigured();
  console.log(`[headless] listening on http://${bound.host}:${bound.port}`);

  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
}

void main().catch((err) => {
  console.error('[headless] fatal startup error:', err);
  process.exit(1);
});
