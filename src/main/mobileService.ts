import { app } from 'electron';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { APP_NAME, IS_DEV_BUILD } from '@shared/app';
import { parseBuildInfo } from '@shared/buildInfo';
import {
  mobileLanHosts, tailscaleOrigin, type MobileDesktopInfo, type MobileLan, type MobilePairingCode, type MobileRange, type MobileServerStatus,
  type MobileTransport,
} from '@shared/mobileCompanion';
import { mobileActivityPush } from './mobileActivityPush';
import { createMobilePairing, desktopMachineName } from './mobilePairing';
import { mobileOverview } from './mobileData';
import { startMobileServer } from './mobileServer';
import { detectTailscaleAddress } from './mobileTailscale';
import { startMobileLan, startMobileTailcat } from './mobileHost';
import { bundledTailcatPath } from './paths';
import { getSecrets, revokeMobilePhone, setMobileAccess, setMobileLan, setMobileTailcat } from './settingsStore';
import { usage } from './usagePoller';
import { allowLanFirewall, lanFirewallWatch, readLanFirewall } from './windowsFirewall';

const MOBILE_PORT = 47329;
/** Fixed so a phone's saved LAN addresses survive restarts; mDNS advertises it either way. */
const MOBILE_LAN_PORT = 47330;
/** Recheck while Settings polls status so rules added by hand show up. */
const FIREWALL_RECHECK_MS = 30_000;
const TOKEN_BYTES = 32;
const demo = () => !app.isPackaged && app.commandLine.hasSwitch('mobile-demo') &&
  app.commandLine.hasSwitch('user-data-dir') && app.commandLine.hasSwitch('proxy-endpoint');
let running: Awaited<ReturnType<typeof startMobileServer>> | null = null;
let pushes: ReturnType<typeof mobileActivityPush> | null = null;
let pairing: ReturnType<typeof createMobilePairing> | null = null;
let tailcat: Awaited<ReturnType<typeof startMobileTailcat>> | null = null;
let tailcatStarting = false;
let tailcatError: string | null = null;
let lan: Awaited<ReturnType<typeof startMobileLan>> | null = null;
let firewallWatch: ReturnType<typeof lanFirewallWatch> | null = null;
let lanError: string | null = null;
let transition = Promise.resolve();

export function mobileStatus(): MobileServerStatus {
  const url = running?.url ?? null;
  const check = lan?.active ? firewallWatch?.current() : null;
  return {
    url,
    tailcatReady: tailcat?.active === true,
    tailcatStarting,
    tailcatError: tailcatError ?? (tailcat && !tailcat.active ? 'Tailcat stopped. Try starting it again.' : null),
    simulatorPairing: demo() && url && pairing ? pairing.issue('simulator', url, lanRoute(), true).code : null,
    phones: pairing?.phones() ?? [],
    legacyAccess: !!url && !getSecrets().mobileLegacyRevoked,
    lan: lan?.active ? { discoverable: lan.discoverable, firewall: check?.firewall ?? null, firewallError: check?.error ?? null } : null,
    lanError: lanError ?? (lan && !lan.active ? 'The local network listener stopped. iPhones connect through Tailcat or Tailscale.' : null),
  };
}

/** Read per code and snapshot, so phones get the desktop's current addresses. */
function lanRoute(): MobileLan | undefined {
  return lan?.active ? { pin: lan.pin, port: lan.port, hosts: mobileLanHosts(networkInterfaces()) } : undefined;
}

export function mobilePairingCode(transport: Exclude<MobileTransport, 'simulator'>, origin?: string): MobilePairingCode {
  if (!pairing || !running) throw new Error('Enable mobile access first.');
  if (transport === 'tailcat' && tailcat?.active) return pairing.issue(transport, tailcat.address, lanRoute());
  if (transport !== 'tailscale') throw new Error('Start Tailcat before pairing.');
  const address = tailscaleOrigin(origin ?? '');
  if (!address) throw new Error('Enter the HTTPS address Tailscale Serve printed.');
  return pairing.issue(transport, address, lanRoute());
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

function aboutDesktop(access: ReturnType<typeof createMobilePairing>, phoneId: string | null): MobileDesktopInfo {
  const { version, build, modified } = parseBuildInfo(app.getVersion(), __APP_BUILD__, null);
  return { app: APP_NAME, dev: IS_DEV_BUILD, version, build, modified, machine: desktopMachineName(), pairedAt: access.pairedAt(phoneId) };
}

async function listen(key: string): Promise<void> {
  const root = path.join(app.getAppPath(), 'out', 'mobile-ui');
  // Packaged builds cache mobile UI in memory; unpackaged dev builds read fresh from disk per request.
  const ui = app.isPackaged ? readMobileUiBundle(root) : () => readMobileUiBundle(root);
  const access = createMobilePairing(key);
  const sender = mobileActivityPush();
  try {
    const overview = async (range: MobileRange) => ({ ...await mobileOverview(range), lan: lanRoute() });
    running = await startMobileServer(demo() ? 0 : MOBILE_PORT, access, overview, ui, sender.register, async ({ accountId, grantId }) => {
      if (!usage.latest()?.credentials.some((c) => c.authIndex === accountId && !c.disabled && !c.apiKey)) throw new Error('Account not found');
      return usage.useResetCredit(accountId, grantId);
    }, (phoneId) => aboutDesktop(access, phoneId));
  } catch (error) { sender.close(); throw error; }
  pushes = sender;
  pairing = access;
}

/** Saves a host's identity when it differs from the stored one; a host whose identity can't be saved is closed. */
async function keepIdentity<T extends { identity: Record<string, unknown>; close(): Promise<void> }>(
  host: T, saved: unknown, save: (identity: Record<string, unknown>) => Promise<void>,
): Promise<T> {
  try {
    if (JSON.stringify(host.identity) !== JSON.stringify(saved)) await save(host.identity);
    return host;
  } catch (error) {
    await host.close();
    throw error;
  }
}

/** The LAN route is optional: without it phones use Tailcat or Tailscale. */
async function openLan(): Promise<void> {
  if (!running) return;
  try {
    const saved = getSecrets().mobileLan;
    lan = await keepIdentity(await startMobileLan(running.url, demo() ? 0 : MOBILE_LAN_PORT, saved), saved, setMobileLan);
    const { port } = lan;
    firewallWatch = lanFirewallWatch(() => readLanFirewall(bundledTailcatPath(), port), FIREWALL_RECHECK_MS);
    void firewallWatch.refresh();
    lanError = null;
  } catch (error) {
    console.error('[mobile] LAN listener failed:', error);
    lanError = 'The local network listener could not start. iPhones connect through Tailcat or Tailscale.';
  }
}

async function openTailcat(): Promise<void> {
  if (!running || tailcat?.active) return;
  tailcatStarting = true;
  tailcatError = null;
  try {
    const saved = getSecrets().mobileTailcat;
    tailcat = await keepIdentity(await startMobileTailcat(running.url, saved), saved, setMobileTailcat);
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

export async function allowMobileLanFirewall(): Promise<MobileServerStatus> {
  const watch = firewallWatch;
  if (!lan?.active || !watch) throw new Error('Enable mobile access first.');
  await allowLanFirewall(bundledTailcatPath(), lan.port);
  await watch.refresh();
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
  const previousLan = lan;
  lan = null;
  firewallWatch = null;
  lanError = null;
  await Promise.all([previous?.close(), previousTailcat?.close(), previousLan?.close()]);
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
      await openLan();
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
