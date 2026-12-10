import { app } from 'electron';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { tailscaleOrigin, type MobilePairingCode, type MobileServerStatus, type MobileTransport } from '@shared/mobileCompanion';
import { mobileActivityPush } from './mobileActivityPush';
import { createMobilePairing } from './mobilePairing';
import { mobileOverview } from './mobileData';
import { startMobileServer } from './mobileServer';
import { detectTailscaleAddress } from './mobileTailscale';
import { startMobileTailcat } from './mobileTailcat';
import { getSecrets, revokeMobilePhone, setMobileAccess, setMobileTailcat } from './settingsStore';
import { usage } from './usagePoller';

const MOBILE_PORT = 47329;
const TOKEN_BYTES = 32;
const demo = () => !app.isPackaged && app.commandLine.hasSwitch('mobile-demo') &&
  app.commandLine.hasSwitch('user-data-dir') && app.commandLine.hasSwitch('proxy-endpoint');
let running: Awaited<ReturnType<typeof startMobileServer>> | null = null;
let pushes: ReturnType<typeof mobileActivityPush> | null = null;
let pairing: ReturnType<typeof createMobilePairing> | null = null;
let tailcat: Awaited<ReturnType<typeof startMobileTailcat>> | null = null;
let tailcatStarting = false;
let tailcatError: string | null = null;
let transition = Promise.resolve();

export function mobileStatus(): MobileServerStatus {
  const url = running?.url ?? null;
  return {
    url,
    tailcatReady: tailcat?.active === true,
    tailcatStarting,
    tailcatError: tailcatError ?? (tailcat && !tailcat.active ? 'Tailcat stopped. Try starting it again.' : null),
    simulatorPairing: demo() && url && pairing ? pairing.issue('simulator', url, true).code : null,
    phones: pairing?.phones() ?? [],
    legacyAccess: !!url && !getSecrets().mobileLegacyRevoked,
  };
}

export function mobilePairingCode(transport: Exclude<MobileTransport, 'simulator'>, origin?: string): MobilePairingCode {
  if (!pairing || !running) throw new Error('Enable mobile access first.');
  if (transport === 'tailcat' && tailcat?.active) return pairing.issue(transport, tailcat.address);
  if (transport !== 'tailscale') throw new Error('Start Tailcat before pairing.');
  const address = tailscaleOrigin(origin ?? '');
  if (!address) throw new Error('Enter the HTTPS address Tailscale Serve printed.');
  return pairing.issue(transport, address);
}

export function mobileTailscaleAddress(): Promise<string | null> {
  return running ? detectTailscaleAddress(running.url) : Promise.resolve(null);
}

export async function mobileRevokePhone(id: string | null): Promise<MobileServerStatus> {
  await revokeMobilePhone(id);
  pushes?.revoke(id);
  return mobileStatus();
}

function change(next: () => Promise<void>): Promise<void> {
  const operation = transition.then(next);
  transition = operation.catch(() => undefined);
  return operation;
}

function readMobileUiBundle(root: string) {
  return {
    javascript: readFileSync(path.join(root, 'app.js'), 'utf8'),
    stylesheet: readFileSync(path.join(root, 'app.css'), 'utf8'),
  };
}

async function listen(key: string): Promise<void> {
  const root = path.join(app.getAppPath(), 'out', 'mobile-ui');
  // Packaged builds cache mobile UI in memory; unpackaged dev builds read fresh from disk per request.
  const ui = app.isPackaged ? readMobileUiBundle(root) : () => readMobileUiBundle(root);
  const access = createMobilePairing(key);
  const sender = mobileActivityPush();
  try {
    running = await startMobileServer(demo() ? 0 : MOBILE_PORT, access, mobileOverview, ui, sender.register, async ({ accountId, grantId }) => {
      if (!usage.latest()?.credentials.some((c) => c.authIndex === accountId && !c.disabled && !c.apiKey)) throw new Error('Account not found');
      return usage.useResetCredit(accountId, grantId);
    });
  } catch (error) { sender.close(); throw error; }
  pushes = sender;
  pairing = access;
}

async function openTailcat(): Promise<void> {
  if (!running || tailcat?.active) return;
  tailcatStarting = true;
  tailcatError = null;
  try {
    const saved = getSecrets().mobileTailcat;
    const host = await startMobileTailcat(running.url, saved);
    try {
      if (JSON.stringify(host.identity) !== JSON.stringify(saved)) await setMobileTailcat(host.identity);
    } catch (error) {
      await host.close();
      throw error;
    }
    tailcat = host;
  } catch {
    tailcatError = 'Tailcat could not start. Check your internet connection and try again.';
  } finally {
    tailcatStarting = false;
  }
}

export async function retryMobileTailcat(): Promise<MobileServerStatus> {
  await change(openTailcat);
  return mobileStatus();
}

async function close(): Promise<void> {
  pushes?.close();
  pushes = null;
  const previous = running;
  running = null;
  pairing = null;
  const previousTailcat = tailcat;
  tailcat = null;
  tailcatError = null;
  await Promise.all([previous?.close(), previousTailcat?.close()]);
}

export async function setMobileEnabled(enabled: boolean): Promise<MobileServerStatus> {
  await change(async () => {
    if (!enabled) {
      await setMobileAccess(undefined);
      await close();
    } else if (!running) {
      const key = getSecrets().mobileAccess ?? randomBytes(TOKEN_BYTES).toString('base64url');
      await listen(key);
      try { await setMobileAccess(key); }
      catch (error) { await close(); throw error; }
      if (getSecrets().mobileTailcat) void retryMobileTailcat();
    }
  });
  return mobileStatus();
}

export function restoreMobileAccess(): void {
  if (demo() || getSecrets().mobileAccess) {
    void setMobileEnabled(true).catch((error: unknown) => console.error('[mobile] could not start:', error));
  }
}

export const stopMobileAccess = () => change(close);
