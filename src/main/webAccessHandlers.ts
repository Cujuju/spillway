import { isEncryptedUrl } from '@shared/remoteInstances';
import type { AppSettings } from '@shared/settings';
import type { WebAccess, WebAddress, WebInstance, WebLanEndpoint } from '@shared/webAccess';
import type { Handlers } from './ipcHandlers';
import { desktopMachineName } from './mobilePairing';
import { appPaths } from './paths';
import { getSecrets, getSettings, removeWebLink, rotateWebAccessToken } from './settingsStore';
import { clearLoginCodes, issueLoginCode } from './webLoginCodes';
import type { WebServer } from './webServer';

/** Set once ensureWebAccessToken has run, which both hosts do before serving. */
export const webInstance = (linksOthers: boolean, lan?: WebLanEndpoint): WebInstance => ({ id: getSecrets().webInstanceId!, name: desktopMachineName(), linksOthers, pin: lan?.pin });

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
  /** Why only its local network listener isn't. */
  lanError?(): string | null;
}

/** The Instances page's view of this web server, and the changes it can make. `linkOnly` callers get nothing that signs in a browser. */
export function webAccessHandlers(source: WebAccessSource, linkOnly = false): Pick<Handlers, 'webAccess' | 'webInvite' | 'rotateWebToken' | 'removeWebLink'> {
  const read = async (): Promise<WebAccess> => {
    // Read before awaiting, so a request a rotation overtakes never returns the new token.
    const { webAccessToken, webLinks } = getSecrets();
    return {
      addresses: source.server() ? await source.addresses() : [],
      token: linkOnly ? '' : webAccessToken ?? '',
      links: (webLinks ?? []).map(({ id, name, linkedAt }) => ({ id, name, linkedAt })),
      error: source.error?.() ?? null,
      lanError: source.lanError?.() ?? null,
    };
  };
  return {
    webAccess: read,
    webInvite: async (forLink) => {
      if (!source.server()) return null;
      // Issued before awaiting, so a rotation that overtakes this request also spends its code.
      const code = issueLoginCode(appPaths.webLoginCodesDir, linkOnly || forLink ? 'link' : 'any');
      const addresses = await source.addresses();
      // Headless can also listen unencrypted on the local network, for browsers only.
      const urls = addresses.filter(({ pin, url }) => !pin && isEncryptedUrl(url)).map(({ url }) => url);
      const pinned = addresses.filter(({ pin }) => pin);
      const pin = pinned[0]?.pin;
      return { code, urls, instance: getSecrets().webInstanceId!, ...(pin ? { pinned: { urls: pinned.map(({ url }) => url), pin } } : {}) };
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
