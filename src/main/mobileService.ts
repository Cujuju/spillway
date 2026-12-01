import { app } from 'electron';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { encodeMobilePairing, tailscaleOrigin, type MobileServerStatus } from '@shared/mobileCompanion';
import { mobileOverview } from './mobileData';
import { startMobileServer } from './mobileServer';
import { startMobileTailcat } from './mobileTailcat';
import { getSecrets, setMobileAccess, setMobileTailcat } from './settingsStore';

const MOBILE_PORT = 47329;
const TOKEN_BYTES = 32;
const demo = () => !app.isPackaged && app.commandLine.hasSwitch('mobile-demo') &&
  app.commandLine.hasSwitch('user-data-dir') && app.commandLine.hasSwitch('proxy-endpoint');
let running: Awaited<ReturnType<typeof startMobileServer>> | null = null;
let token: string | null = null;
let tailcat: Awaited<ReturnType<typeof startMobileTailcat>> | null = null;
let tailcatStarting = false;
let tailcatError: string | null = null;
let transition = Promise.resolve();

export function mobileStatus(): MobileServerStatus {
  const url = running?.url ?? null;
  return {
    url,
    tailcatPairing: token && tailcat?.active ? encodeMobilePairing({ version: 1, transport: 'tailcat', address: tailcat.address, token }) : null,
    tailcatStarting,
    tailcatError: tailcatError ?? (tailcat && !tailcat.active ? 'Tailcat stopped. Try starting it again.' : null),
    simulatorPairing: demo() && url && token ? encodeMobilePairing({ version: 1, transport: 'simulator', address: url, token }) : null,
  };
}

export function mobileTailscalePairing(origin: string): string {
  if (!token || !running) throw new Error('Enable mobile access first.');
  const address = tailscaleOrigin(origin);
  if (!address) throw new Error('Enter the HTTPS address Tailscale Serve printed.');
  return encodeMobilePairing({ version: 1, transport: 'tailscale', address, token });
}

function change(next: () => Promise<void>): Promise<void> {
  const operation = transition.then(next);
  transition = operation.catch(() => undefined);
  return operation;
}

async function listen(key: string): Promise<void> {
  const root = path.join(app.getAppPath(), 'out', 'mobile-ui');
  const ui = {
    javascript: readFileSync(path.join(root, 'app.js'), 'utf8'),
    stylesheet: readFileSync(path.join(root, 'app.css'), 'utf8'),
  };
  running = await startMobileServer(demo() ? 0 : MOBILE_PORT, key, mobileOverview, ui);
  token = key;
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
  const previous = running;
  running = null;
  token = null;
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
