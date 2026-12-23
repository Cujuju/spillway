import type { AppSettings } from '@shared/settings';
import type { WebAccess, WebAddress, WebInstance } from '@shared/webAccess';
import type { Handlers } from './ipcHandlers';
import { desktopMachineName } from './mobilePairing';
import { appPaths } from './paths';
import { getSecrets, getSettings, removeWebLink, rotateWebAccessToken } from './settingsStore';
import { clearLoginCodes, issueLoginCode } from './webLoginCodes';
import type { WebServer } from './webServer';

/** Set once ensureWebAccessToken has run, which both hosts do before serving. */
export const webInstance = (linksOthers: boolean): WebInstance => ({ id: getSecrets().webInstanceId!, name: desktopMachineName(), linksOthers });

/**
 * What a remote caller's settings can't change here: web access, which would need a trip to this machine to turn back on,
 * and the program run as the proxy.
 */
const keepLocalSettings = (next: AppSettings, current: AppSettings): AppSettings => ({
  ...next, webAccess: current.webAccess, proxy: { ...next.proxy, executablePath: current.proxy.executablePath },
});

/** The handlers as remote callers get them, on the desktop and headless alike. */
export const remoteHandlers = (handlers: Handlers): Handlers => ({
  ...handlers, setSettings: (next) => handlers.setSettings(keepLocalSettings(next, getSettings())),
});

export interface WebAccessSource {
  server(): WebServer | null;
  addresses(): Promise<WebAddress[]>;
  /** Why the server isn't running, if it should be. */
  error?(): string | null;
}

/** The Instances page's view of this Spillway's web server, and the changes it can make. */
export function webAccessHandlers(source: WebAccessSource): Pick<Handlers, 'webAccess' | 'webInvite' | 'rotateWebToken' | 'removeWebLink'> {
  const read = async (): Promise<WebAccess> => {
    // Read before awaiting, so a request a rotation overtakes never returns the new token.
    const { webAccessToken, webLinks } = getSecrets();
    return {
      addresses: source.server() ? await source.addresses() : [],
      token: webAccessToken ?? '',
      links: (webLinks ?? []).map(({ id, name, linkedAt }) => ({ id, name, linkedAt })),
      error: source.error?.() ?? null,
    };
  };
  return {
    webAccess: read,
    webInvite: async () => {
      if (!source.server()) return null;
      // Issued before awaiting, so a rotation that overtakes this request also spends its code.
      const code = issueLoginCode(appPaths.webLoginCodesDir);
      const urls = (await source.addresses()).map(({ url }) => url);
      return { code, urls, instance: getSecrets().webInstanceId! };
    },
    rotateWebToken: async () => {
      await rotateWebAccessToken();
      clearLoginCodes(appPaths.webLoginCodesDir);
      source.server()?.revokeTokenAccess();
      return read();
    },
    removeWebLink: async (id) => {
      await removeWebLink(id);
      source.server()?.disconnectLink(id);
      return read();
    },
  };
}
