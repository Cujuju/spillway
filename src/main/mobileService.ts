import { app } from 'electron';
import { randomBytes } from 'node:crypto';
import { encodeMobilePairing, tailscaleOrigin, type MobileServerStatus } from '@shared/mobileCompanion';
import { mobileOverview } from './mobileData';
import { startMobileServer } from './mobileServer';
import { getSecrets, setMobileAccess } from './settingsStore';

const MOBILE_PORT = 47329;
const TOKEN_BYTES = 32;
const demo = () => !app.isPackaged && app.commandLine.hasSwitch('mobile-demo') &&
  app.commandLine.hasSwitch('user-data-dir') && app.commandLine.hasSwitch('proxy-endpoint');
let running: Awaited<ReturnType<typeof startMobileServer>> | null = null;
let token: string | null = null;
let transition = Promise.resolve();

export function mobileStatus(): MobileServerStatus {
  const url = running?.url ?? null;
  return {
    url,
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
  running = await startMobileServer(demo() ? 0 : MOBILE_PORT, key, mobileOverview);
  token = key;
}

async function close(): Promise<void> {
  const previous = running;
  running = null;
  token = null;
  await previous?.close();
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
