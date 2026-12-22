import path from 'node:path';
import type { AppSettings } from '@shared/settings';
import { systemHourCycle } from './hourCycle';
import { appPaths } from './paths';
import { remoteSession } from './remoteService';
import { createRpcHandlers } from './rpcHandlers';
import { hostRuntime } from './runtime';
import { ensureWebAccessToken, getSecrets, getSettings, onSettingsChange, saveWebLink } from './settingsStore';
import { unattendedUi } from './unattendedUi';
import { updates } from './updater';
import { webAccessHandlers, webInstance } from './webAccessHandlers';
import { reachesPrivately, webAddresses, type WebEndpoint } from './webAddresses';
import { redeemLoginCode } from './webLoginCodes';
import { createWebServer, webPort, type WebServer } from './webServer';

/** Every interface, so a Tailscale address that appears later still works; `reachesPrivately` drops the rest. */
const LISTEN_HOST = '0.0.0.0';

let running: { server: WebServer; endpoint: WebEndpoint } | null = null;
let failure: string | null = null;
let transition = Promise.resolve();

const lanAllowed = () => getSettings().webAccess.lan;

const access = webAccessHandlers({
  server: () => running?.server ?? null,
  addresses: async () => (await webAddresses(running!.endpoint)).filter(({ kind }) => kind !== 'network' || lanAllowed()),
  error: () => failure,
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
    host: LISTEN_HOST,
    port: webPort(process.env.SPILLWAY_WEB_PORT),
    staticDir: path.join(hostRuntime().appPath(), 'out', 'renderer'),
    // Turning access off from afar, or resetting settings there, would need a trip to this machine to undo.
    handlers: { ...handlers, setSettings: (next) => handlers.setSettings({ ...next, webAccess: getSettings().webAccess }) },
    getAccessToken: () => getSecrets().webAccessToken ?? '',
    links: { list: () => getSecrets().webLinks ?? [], save: saveWebLink },
    redeemLoginCode: (code) => redeemLoginCode(appPaths.webLoginCodesDir, code),
    instance: () => webInstance(true),
    acceptsConnection: (socket) => lanAllowed() || reachesPrivately(socket),
    platform: process.platform,
    hourCycle: systemHourCycle(),
  });
}

async function close(cut = false): Promise<void> {
  const previous = running;
  running = null;
  failure = null;
  await previous?.server.close(cut);
}

/** Restarts on every change, so turning access or the local network off also cuts whoever was using it. */
async function apply({ enabled }: AppSettings['webAccess']): Promise<void> {
  await close(true);
  if (!enabled) return;
  try {
    await ensureWebAccessToken();
    const server = createServer();
    running = { endpoint: await server.start(), server };
  } catch (error) {
    console.error('[web] could not start:', error);
    const inUse = (error as NodeJS.ErrnoException).code === 'EADDRINUSE';
    failure = inUse ? `Port ${webPort(process.env.SPILLWAY_WEB_PORT)} is in use by another program` : error instanceof Error ? error.message : String(error);
  }
}

const change = (next: () => Promise<void>) => { transition = transition.then(next, next); return transition; };

/** The desktop app's web API, which linked Spillways control it through. Off unless Settings → Instances turns it on. */
export const webService = {
  start(): void {
    void change(() => apply(getSettings().webAccess));
    onSettingsChange((next, prev) => {
      if (next.webAccess.enabled !== prev.webAccess.enabled || next.webAccess.lan !== prev.webAccess.lan) void change(() => apply(next.webAccess));
    });
  },
  stop: () => change(() => close()),
  broadcast: (channel: string, payload: unknown) => running?.server.broadcast(channel, payload),
  /** For this app's own window; null while turned off. */
  handlers: {
    ...access,
    webAccess: async () => { await transition; return getSettings().webAccess.enabled ? access.webAccess() : null; },
    webInvite: async () => { await transition; return access.webInvite(); },
  },
};
