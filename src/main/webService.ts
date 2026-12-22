import path from 'node:path';
import type { AppSettings } from '@shared/settings';
import { systemHourCycle } from './hourCycle';
import { desktopMachineName } from './mobilePairing';
import { appPaths } from './paths';
import { remoteSession } from './remoteService';
import { createRpcHandlers } from './rpcHandlers';
import { hostRuntime } from './runtime';
import { ensureWebAccessToken, getSecrets, getSettings, onSettingsChange, saveWebLink } from './settingsStore';
import { unattendedUi } from './unattendedUi';
import { updates } from './updater';
import { remoteHandlers, webAccessHandlers, webInstance } from './webAccessHandlers';
import { reachesPrivately, webAddresses, type WebEndpoint } from './webAddresses';
import { openWebLan, startWebDiscovery, type FoundSpillway } from './webLan';
import { redeemLoginCode } from './webLoginCodes';
import { createWebServer, EVERY_INTERFACE, webPort, type WebServer } from './webServer';

let running: { server: WebServer; endpoint: WebEndpoint } | null = null;
let failure: string | null = null;
let lanFailure: string | null = null;
let discovery: Awaited<ReturnType<typeof startWebDiscovery>> | null = null;
/** Tells a stopped discovery's late reports from the current one's. */
let discoveryRun = 0;
let transition = Promise.resolve();

const configuredPort = () => webPort(process.env.SPILLWAY_WEB_PORT);

const access = webAccessHandlers({
  server: () => running?.server ?? null,
  // The plain listener drops local network connections.
  addresses: async () => (await webAddresses(running!.endpoint)).filter(({ kind, pin }) => kind !== 'network' || pin),
  error: () => failure,
  lanError: () => lanFailure,
});

function createServer(): WebServer {
  const handlers = createRpcHandlers({
    ...unattendedUi('from another computer'),
    ...access,
    updateStatus: () => updates.status(),
    checkForUpdates: () => updates.check(),
    downloadUpdate: () => updates.download(),
    installUpdate: () => updates.quitAndInstall(),
    acceptInvite: (invite) => remoteSession.accept(invite).then(() => undefined),
  });
  return createWebServer({
    // So a Tailscale address that appears later still works; `reachesPrivately` drops the rest.
    host: EVERY_INTERFACE,
    port: configuredPort(),
    staticDir: path.join(hostRuntime().appPath(), 'out', 'renderer'),
    handlers: remoteHandlers(handlers),
    getAccessToken: () => getSecrets().webAccessToken ?? '',
    links: { list: () => getSecrets().webLinks ?? [], save: saveWebLink },
    redeemLoginCode: (code) => redeemLoginCode(appPaths.webLoginCodesDir, code),
    instance: () => webInstance(true, running?.endpoint.lan),
    acceptsConnection: (socket) => reachesPrivately(socket),
    platform: process.platform,
    hourCycle: systemHourCycle(),
  });
}

async function close(cut = false): Promise<void> {
  const previous = running;
  running = null;
  failure = null;
  lanFailure = null;
  await previous?.server.close(cut);
}

function startError(error: unknown, port: number): string {
  if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') return `Port ${port} is in use by another program`;
  return error instanceof Error ? error.message : String(error);
}

/** Restarts on every change, so turning access or the local network off also cuts whoever was using it. */
async function apply({ enabled, lan }: AppSettings['webAccess']): Promise<void> {
  await close(true);
  if (!enabled) return;
  try {
    await ensureWebAccessToken();
    const server = createServer();
    running = { endpoint: await server.start(), server };
  } catch (error) {
    console.error('[web] could not start:', error);
    failure = startError(error, configuredPort());
    return;
  }
  if (!lan) return;
  try {
    running.endpoint.lan = await openWebLan(running.server, configuredPort());
  } catch (error) {
    console.error('[web] could not listen on the local network:', error);
    lanFailure = startError(error, configuredPort() + 1);
  }
}

async function stopDiscovery(): Promise<void> {
  discoveryRun++;
  const previous = discovery;
  discovery = null;
  remoteSession.setNearby([], null);
  await previous?.close();
}

/** Follows the server: this computer is only advertised while others can reach it. */
async function applyDiscovery(): Promise<void> {
  await stopDiscovery();
  if (!getSettings().webAccess.discover) return;
  const run = discoveryRun;
  const lan = running?.endpoint.lan;
  let found: FoundSpillway[] = [];
  let problem: string | null = null;
  const report = () => { if (run === discoveryRun) remoteSession.setNearby(found, problem); };
  try {
    discovery = await startWebDiscovery({ browse: true, advertise: lan && { ...lan, name: desktopMachineName() } }, (next) => { found = next; report(); });
    if (lan && !discovery.discoverable) problem = "Other computers can't find this one: another program is using UDP port 5353";
    void discovery.closed.then(() => {
      found = [];
      problem = 'Discovery stopped. Turn it off and on again';
      report();
    });
  } catch (error) {
    console.error('[web] could not start discovery:', error);
    problem = error instanceof Error ? error.message : String(error);
  }
  report();
}

const change = (next: () => Promise<void>) => { transition = transition.then(next, next); return transition; };

/** The desktop app's web API, which linked Spillways control it through. Off unless Settings → Instances turns it on. */
export const webService = {
  start(): void {
    void change(() => apply(getSettings().webAccess));
    void change(applyDiscovery);
    onSettingsChange((next, prev) => {
      const served = next.webAccess.enabled !== prev.webAccess.enabled || next.webAccess.lan !== prev.webAccess.lan;
      if (served) void change(() => apply(next.webAccess));
      if (served || next.webAccess.discover !== prev.webAccess.discover) void change(applyDiscovery);
    });
  },
  stop: () => change(async () => { await stopDiscovery(); await close(); }),
  broadcast: (channel: string, payload: unknown) => running?.server.broadcast(channel, payload),
  /** For this app's own window; null while turned off. */
  handlers: {
    ...access,
    webAccess: async () => { await transition; return getSettings().webAccess.enabled ? access.webAccess() : null; },
    webInvite: async () => { await transition; return access.webInvite(); },
  },
};
