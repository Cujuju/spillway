import { existsSync, readFileSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { isEncryptedUrl } from '@shared/remoteInstances';
import { LOGIN_CODE_TTL_MINUTES, pairingCodeText, webLoginUrl, type PairingRequest } from '@shared/webAccess';
import { appPaths } from './paths';
import { writeFileAtomic } from './settingsStore';
import { webAddresses, type WebEndpoint } from './webAddresses';
import { issueLoginCode } from './webLoginCodes';

const PRIVATE_FILE_MODE = 0o600;
const LINK_CODE_WAIT_MS = 5 * 60_000;
const LINK_CODE_POLL_MS = 500;

/** Hands the code on show to `--link-code`, which runs beside the daemon. */
export function savePairing(request: PairingRequest | null): void {
  if (request) writeFileAtomic(appPaths.webPairingFile, JSON.stringify(request), { mode: PRIVATE_FILE_MODE });
  else rmSync(appPaths.webPairingFile, { force: true });
}

function savedPairing(): PairingRequest | null {
  try {
    const request = JSON.parse(readFileSync(appPaths.webPairingFile, 'utf8')) as PairingRequest;
    return request.expiresAt > Date.now() ? request : null;
  } catch { return null; }
}

/** `--link-code`: waits for a computer to ask, then gives the code to type there. */
export async function linkCodeText(waitMs = LINK_CODE_WAIT_MS): Promise<string> {
  const until = Date.now() + waitMs;
  for (;;) {
    const request = savedPairing();
    if (request) return `Code for "${request.name}": ${pairingCodeText(request.code)}\nEnter it only on a computer you are using.`;
    if (Date.now() >= until) throw new Error('No computer asked to link');
    await delay(LINK_CODE_POLL_MS);
  }
}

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
