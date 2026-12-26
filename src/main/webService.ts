import path from 'node:path';
import type { MobileLanFirewall } from '@shared/mobileCompanion';
import { EVENTS } from '@shared/ipcChannels';
import type { RemoteInstancesState } from '@shared/remoteInstances';
import type { AppSettings } from '@shared/settings';
import type { PairingRequest } from '@shared/webAccess';
import { systemHourCycle } from './hourCycle';
import { desktopMachineName } from './mobilePairing';
import { appPaths, bundledTailcatPath } from './paths';
import { remoteSession } from './remoteService';
import { createRpcHandlers } from './rpcHandlers';
import { hostRuntime } from './runtime';
import { ensureWebAccessToken, getSecrets, getSettings, onSettingsChange, saveWebLink } from './settingsStore';
import { unattendedUi } from './unattendedUi';
import { updates } from './updater';
import { remoteHandlers, webAccessHandlers, webInstance } from './webAccessHandlers';
import { fromPrivateNetwork, reachesPrivately, webAddresses, type WebEndpoint } from './webAddresses';
import { openWebLan, runWebDiscovery, type WebDiscovery } from './webLan';
import { redeemLoginCode } from './webLoginCodes';
import { createPairingHost } from './webPairing';
import { createWebServer, EVERY_INTERFACE, webPort, type WebServer } from './webServer';
import { showMainWindow } from './window';
import { allowLanFirewall, readLanFirewall, type LanFirewallTarget } from './windowsFirewall';

let running: { server: WebServer; endpoint: WebEndpoint } | null = null;
let failure: string | null = null;
let lanFailure: string | null = null;
let discovery: WebDiscovery | null = null;
let transition = Promise.resolve();

/** For the web page, which lists no instances. */
let shownPairing: PairingRequest | null = null;
const webInstances = (): RemoteInstancesState => ({ activeId: null, instances: [], nearby: [], nearbyError: null, pairing: shownPairing });

const pairing = createPairingHost({
  pin: () => running?.endpoint.lan?.pin ?? null,
  invite: async () => access.webInvite(true),
  show(request) {
    shownPairing = request;
    remoteSession.setPairing(request);
    running?.server.broadcast(EVENTS.onRemoteInstances, webInstances());
    if (request) showMainWindow();
  },
});

const configuredPort = () => webPort(process.env.SPILLWAY_WEB_PORT);

const access = webAccessHandlers({
  server: () => running?.server ?? null,
  // The plain listener drops local network connections, and loopback is no use to other computers.
  addresses: async () => (await webAddresses(running!.endpoint)).filter(({ kind, pin }) => (kind !== 'network' && kind !== 'local') || pin),
  error: () => failure,
  lanError: () => lanFailure,
});

function createServer(): WebServer {
  const handlers = createRpcHandlers({
    ...unattendedUi('from another computer'),
    ...access,
    remoteInstances: webInstances,
    dismissPairing: async () => pairing.end(),
    updateStatus: () => updates.status(),
    checkForUpdates: () => updates.check(),
    downloadUpdate: () => updates.download(),
    installUpdate: () => updates.quitAndInstall(),
    acceptInvite: (invite) => remoteSession.accept(invite, { introduced: true }).then(() => undefined),
  });
  return createWebServer({
    // So a Tailscale address that appears later still works; `reachesPrivately` drops the rest.
    host: EVERY_INTERFACE,
    port: configuredPort(),
    staticDir: path.join(hostRuntime().appPath(), 'out', 'renderer'),
    handlers: remoteHandlers(handlers),
    getAccessToken: () => getSecrets().webAccessToken ?? '',
    links: { list: () => getSecrets().webLinks ?? [], save: saveWebLink },
    redeemLoginCode: (code, use) => redeemLoginCode(appPaths.webLoginCodesDir, code, use),
    pairing: { ...pairing, accepts: fromPrivateNetwork },
    instance: () => webInstance(true, running?.endpoint.lan),
    acceptsConnection: (socket) => reachesPrivately(socket),
    platform: process.platform,
    hourCycle: systemHourCycle(),
  });
}

async function close(cut = false): Promise<void> {
  const previous = running;
  pairing.end();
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
  const previous = discovery;
  discovery = null;
  // It reports nothing once closing.
  const closed = previous?.close();
  remoteSession.setNearby([], null);
  await closed;
}

/** Follows the server: this computer is only advertised while others can reach it. */
async function applyDiscovery(): Promise<void> {
  await stopDiscovery();
  if (!getSettings().webAccess.discover) return;
  const lan = running?.endpoint.lan;
  discovery = runWebDiscovery({ browse: true, advertise: lan && { ...lan, name: desktopMachineName() } }, (found, problem) => remoteSession.setNearby(found, problem));
}

/** null while nothing listens on the local network. This process holds the listener; the bundled host answers discovery. */
function firewallTarget(): LanFirewallTarget | null {
  const lan = running?.endpoint.lan;
  return lan ? { program: process.execPath, port: lan.port, discoveryProgram: bundledTailcatPath() } : null;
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
  searchNearby: () => discovery?.searchAgain(),
  dismissPairing: pairing.end,
  /** null outside Windows, and while the local network isn't served. */
  async firewall(): Promise<MobileLanFirewall | null> {
    await transition;
    const target = firewallTarget();
    return target && readLanFirewall(target);
  },
  async allowFirewall(): Promise<MobileLanFirewall | null> {
    const target = firewallTarget();
    if (!target) throw new Error('Turn on “Also on the local network” first.');
    await allowLanFirewall(target);
    return readLanFirewall(target);
  },
  broadcast: (channel: string, payload: unknown) => running?.server.broadcast(channel, payload),
  /** For this app's own window; null while turned off. */
  handlers: {
    ...access,
    webAccess: async () => { await transition; return getSettings().webAccess.enabled ? access.webAccess() : null; },
    webInvite: async (forLink?: boolean) => { await transition; return access.webInvite(forLink); },
  },
};
