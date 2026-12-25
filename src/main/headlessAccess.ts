import { existsSync, readFileSync } from 'node:fs';
import { isEncryptedUrl } from '@shared/remoteInstances';
import { LOGIN_CODE_TTL_MINUTES, webLoginUrl } from '@shared/webAccess';
import { appPaths } from './paths';
import { writeFileAtomic } from './settingsStore';
import { webAddresses, type WebEndpoint } from './webAddresses';
import { issueLoginCode } from './webLoginCodes';

/** Records where the daemon listens, since its flags and port aren't visible to the CLI. */
export function saveWebEndpoint(endpoint: WebEndpoint): void {
  writeFileAtomic(appPaths.webEndpointFile, JSON.stringify(endpoint));
}

function savedWebEndpoint(): WebEndpoint | null {
  if (!existsSync(appPaths.webEndpointFile)) return null;
  try {
    const { host, port, lan } = JSON.parse(readFileSync(appPaths.webEndpointFile, 'utf8')) as Partial<WebEndpoint>;
    return typeof host === 'string' && typeof port === 'number' ? { host, port, lan } : null;
  } catch { return null; }
}

/** `--login-url`: works while the daemon runs or is still starting; `configured` covers its first start. */
export async function loginUrlText(configured: WebEndpoint): Promise<string> {
  const endpoint = savedWebEndpoint() ?? configured;
  const addresses = await webAddresses(endpoint);
  const code = issueLoginCode(appPaths.webLoginCodesDir);
  const lines = [
    `Open one of these to sign in. It works once, within ${LOGIN_CODE_TTL_MINUTES} minutes:`,
    ...addresses.map((address) => `  ${webLoginUrl(address, code)}`),
  ];
  if (addresses.every(({ kind }) => kind === 'local')) {
    lines.push('', 'Only this machine can open that address. To reach it from another one, run:', `  tailscale serve --bg ${endpoint.port}`,
      'then print a new link.');
  }
  if (addresses.some(({ url }) => !isEncryptedUrl(url))) {
    lines.push('', "Addresses starting with http:// on the local network aren't encrypted. They open in a browser, but another Spillway",
      'won\'t link to them. To link over the local network, use an https:// link. If none is listed, remove SPILLWAY_DISCOVERABLE=0 and restart.');
  }
  return lines.join('\n');
}
