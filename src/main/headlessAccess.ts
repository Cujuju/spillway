import { existsSync, readFileSync } from 'node:fs';
import { webLoginUrl, type WebAccess } from '@shared/webAccess';
import type { Handlers } from './ipcHandlers';
import { appPaths } from './paths';
import { getSecrets, removeWebLink, rotateWebAccessToken, writeFileAtomic } from './settingsStore';
import { webAddresses, type WebEndpoint } from './webAddresses';
import { clearLoginCodes, issueLoginCode, LOGIN_CODE_TTL_MINUTES } from './webLoginCodes';
import type { WebServer } from './webServer';

/** Records where the daemon listens, since its flags and port aren't visible to the CLI. */
export function saveWebEndpoint(endpoint: WebEndpoint): void {
  writeFileAtomic(appPaths.webEndpointFile, JSON.stringify(endpoint));
}

function savedWebEndpoint(): WebEndpoint | null {
  if (!existsSync(appPaths.webEndpointFile)) return null;
  try {
    const { host, port } = JSON.parse(readFileSync(appPaths.webEndpointFile, 'utf8')) as Partial<WebEndpoint>;
    return typeof host === 'string' && typeof port === 'number' ? { host, port } : null;
  } catch { return null; }
}

/** `--login-url`: works while the daemon runs or is still starting; `configured` covers its first start. */
export async function loginUrlText(configured: WebEndpoint): Promise<string> {
  const endpoint = savedWebEndpoint() ?? configured;
  const addresses = await webAddresses(endpoint);
  const code = issueLoginCode(appPaths.webLoginCodesDir);
  const lines = [
    `Open one of these to sign in. It works once, within ${LOGIN_CODE_TTL_MINUTES} minutes:`,
    ...addresses.map(({ url }) => `  ${webLoginUrl(url, code)}`),
  ];
  if (addresses.every(({ kind }) => kind === 'local')) {
    lines.push('', 'Only this machine can open that address. To reach it from another one, run:', `  tailscale serve --bg ${endpoint.port}`,
      'then print a new link.');
  }
  return lines.join('\n');
}

/** The Instances page's view of this daemon's web server, and the changes it can make. */
export function webAccessHandlers(server: () => WebServer, endpoint: () => WebEndpoint): Pick<Handlers, 'webAccess' | 'rotateWebToken' | 'removeWebLink'> {
  const read = async (): Promise<WebAccess> => {
    const { webAccessToken, webLinks } = getSecrets();
    return {
      addresses: await webAddresses(endpoint()),
      token: webAccessToken ?? '',
      links: (webLinks ?? []).map(({ id, name, linkedAt }) => ({ id, name, linkedAt })),
    };
  };
  return {
    webAccess: read,
    rotateWebToken: async () => {
      await rotateWebAccessToken();
      clearLoginCodes(appPaths.webLoginCodesDir);
      server().revokeTokenAccess();
      return read();
    },
    removeWebLink: async (id) => {
      await removeWebLink(id);
      server().disconnectLink(id);
      return read();
    },
  };
}
