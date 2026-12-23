import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import type { FirewallProfile, MobileLanFirewall } from '@shared/mobileCompanion';
import { ELEVATION_DECLINED, psQuote, runWindowsElevated } from './windowsElevation';

const run = promisify(execFile);
export const MDNS_PORT = 5353;
const RULE_GROUP = 'Spillway';

// Windows Firewall COM constants from netfw.h.
const PROFILE_BITS = { domain: 1, private: 2, public: 4 };
const PROFILES = Object.keys(PROFILE_BITS) as FirewallProfile[];
const DIRECTION_IN = 1;
const ACTION_BLOCK = 0;
const ACTION_ALLOW = 1;
const PROTOCOL_TCP = 6;
const PROTOCOL_UDP = 17;
const PROTOCOL_ANY = 256;
const MODIFY_STATE_GP_OVERRIDE = 1;

/** What a local network listener needs let in: TCP to its own program, and mDNS to the one that answers discovery. */
export interface LanFirewallTarget {
  program: string;
  port: number;
  discoveryProgram: string;
}

export interface FirewallRule {
  action: number;
  profiles: number;
  protocol: number;
  localPorts: string;
  localAddresses: string;
  remoteAddresses: string;
  interfaces: string;
  interfaceTypes: string;
  application: string;
}

export interface FirewallSnapshot {
  localPolicyModifyState: number;
  currentProfiles: number;
  profiles: { bit: number; enabled: boolean; blockAll: boolean; defaultInboundAllow: boolean }[];
  rules: FirewallRule[];
}

const SNAPSHOT_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$p = New-Object -ComObject HNetCfg.FwPolicy2
$profiles = @(foreach ($bit in ${Object.values(PROFILE_BITS).join(', ')}) {
  @{
    bit = $bit
    enabled = $p.FirewallEnabled($bit)
    blockAll = $p.BlockAllInboundTraffic($bit)
    defaultInboundAllow = $p.DefaultInboundAction($bit) -eq ${ACTION_ALLOW}
  }
})
$rules = @(foreach ($rule in $p.Rules) {
  if (!$rule.Enabled -or $rule.Direction -ne ${DIRECTION_IN} -or $rule.ServiceName -or $rule.LocalAppPackageId) { continue }
  @{
    action = $rule.Action
    profiles = $rule.Profiles
    protocol = $rule.Protocol
    localPorts = [string]$rule.LocalPorts
    localAddresses = [string]$rule.LocalAddresses
    remoteAddresses = [string]$rule.RemoteAddresses
    interfaces = (@($rule.Interfaces) -join ',')
    interfaceTypes = [string]$rule.InterfaceTypes
    application = [Environment]::ExpandEnvironmentVariables([string]$rule.ApplicationName)
  }
})
ConvertTo-Json -Compress -InputObject @{
  localPolicyModifyState = $p.LocalPolicyModifyState
  currentProfiles = $p.CurrentProfileTypes
  profiles = $profiles
  rules = $rules
}`;

function parseSnapshot(stdout: string): FirewallSnapshot {
  const snapshot = JSON.parse(stdout) as FirewallSnapshot;
  if (!Number.isInteger(snapshot?.localPolicyModifyState) || !Number.isInteger(snapshot.currentProfiles)
    || !Array.isArray(snapshot.profiles) || snapshot.profiles.length !== PROFILES.length
    || !PROFILES.every((name) => snapshot.profiles.some((p) => p?.bit === PROFILE_BITS[name]
      && typeof p.enabled === 'boolean' && typeof p.blockAll === 'boolean' && typeof p.defaultInboundAllow === 'boolean'))
    || !Array.isArray(snapshot.rules) || !snapshot.rules.every((rule) =>
      (rule?.action === ACTION_ALLOW || rule?.action === ACTION_BLOCK)
      && Number.isInteger(rule.profiles) && Number.isInteger(rule.protocol)
      && typeof rule.localPorts === 'string' && typeof rule.localAddresses === 'string'
      && typeof rule.remoteAddresses === 'string' && typeof rule.interfaces === 'string'
      && typeof rule.interfaceTypes === 'string' && typeof rule.application === 'string')) {
    throw new Error('Windows Firewall returned an invalid policy.');
  }
  return snapshot;
}

function includesPort(ports: string, port: number): boolean {
  if (!ports || ports === '*') return true;
  return ports.split(',').some((item) => {
    const [first, last = first] = item.split('-').map(Number);
    return first !== undefined && last !== undefined && first <= port && port <= last;
  });
}

function appliesToLan(rule: FirewallRule, program: string): boolean {
  if (rule.application && rule.application.toLowerCase() !== program.toLowerCase()) return false;
  // Both addresses and the interface are unknown. Require unrestricted rules except for remote LocalSubnet.
  if (rule.interfaces || (rule.localAddresses && rule.localAddresses !== '*')) return false;
  const addresses = rule.remoteAddresses;
  if (addresses && addresses !== '*' && !addresses.split(',').some((item) => item.trim().toLowerCase() === 'localsubnet')) return false;
  return !rule.interfaceTypes || rule.interfaceTypes.split(',').some((item) => /^(all|lan|wireless)$/i.test(item.trim()));
}

export function lanFirewallVerdict(snapshot: FirewallSnapshot, { program, port, discoveryProgram }: LanFirewallTarget): MobileLanFirewall {
  const blocked = (application: string, protocol: number, localPort: number) => PROFILES.filter((name) => {
    const bit = PROFILE_BITS[name];
    const profile = snapshot.profiles.find((p) => p.bit === bit)!;
    if (!profile.enabled) return false;
    if (profile.blockAll) return true;
    let allowed = profile.defaultInboundAllow;
    for (const rule of snapshot.rules) {
      if (!appliesToLan(rule, application) || !(rule.profiles & bit) || (rule.protocol !== protocol && rule.protocol !== PROTOCOL_ANY)) continue;
      if (!includesPort(rule.localPorts, localPort)) continue;
      if (rule.action === ACTION_BLOCK) return true;
      if (rule.action === ACTION_ALLOW) allowed = true;
    }
    return !allowed;
  });
  return {
    connected: PROFILES.filter((name) => snapshot.currentProfiles & PROFILE_BITS[name]),
    listenerBlocked: blocked(program, PROTOCOL_TCP, port),
    discoveryBlocked: blocked(discoveryProgram, PROTOCOL_UDP, MDNS_PORT),
  };
}

export async function readLanFirewall(target: LanFirewallTarget, platform: NodeJS.Platform = process.platform): Promise<MobileLanFirewall | null> {
  if (platform !== 'win32') return null;
  let snapshot: FirewallSnapshot;
  try {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SNAPSHOT_SCRIPT], { windowsHide: true });
    snapshot = parseSnapshot(stdout);
  } catch (cause) {
    throw new Error("Spillway couldn't check Windows Firewall.", { cause });
  }
  if (snapshot.localPolicyModifyState === MODIFY_STATE_GP_OVERRIDE) {
    throw new Error("Group Policy manages Windows Firewall on this PC, so Spillway can't check it.");
  }
  return lanFirewallVerdict(snapshot, target);
}

/** One rule per program and protocol. Finding rules by program instead takes Windows minutes. */
const ruleName = (application: string, protocol: string) =>
  `Spillway-${protocol}-${createHash('sha256').update(application.toLowerCase()).digest('hex').slice(0, 16)}`;

export function allowLanFirewallScript({ program, port, discoveryProgram }: LanFirewallTarget): string {
  const group = psQuote(RULE_GROUP);
  const allow = (name: string, application: string, protocol: string, localPort: number) => [
    `Remove-NetFirewallRule -Name ${psQuote(ruleName(application, protocol))} -ErrorAction SilentlyContinue`,
    `New-NetFirewallRule -Name ${psQuote(ruleName(application, protocol))} -Group ${group} -DisplayName ${psQuote(name)} -Direction Inbound -Action Allow -Program ${psQuote(application)}`
    + ` -Protocol ${protocol} -LocalPort ${psQuote(String(localPort))} -Profile Private -RemoteAddress LocalSubnet`,
  ];
  return [
    "$ErrorActionPreference = 'Stop'",
    ...allow(`Spillway local network (TCP ${port})`, program, 'TCP', port),
    ...allow(`Spillway discovery (UDP ${MDNS_PORT})`, discoveryProgram, 'UDP', MDNS_PORT),
  ].join('\n');
}

export async function allowLanFirewall(target: LanFirewallTarget, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform !== 'win32') throw new Error('Only Windows needs a firewall rule.');
  try {
    await runWindowsElevated(allowLanFirewallScript(target));
  } catch (cause) {
    if (cause instanceof Error && cause.message === ELEVATION_DECLINED) throw cause;
    const stderr = (cause as { stderr?: string }).stderr?.trim();
    throw new Error(`Couldn't add the Windows Firewall rules${stderr ? `: ${stderr}` : ''}.`, { cause });
  }
}

export function lanFirewallWatch(read: () => Promise<MobileLanFirewall | null>, recheckMs: number, now: () => number = Date.now) {
  let firewall: MobileLanFirewall | null = null;
  let error: string | null = null;
  let started: number | null = null;
  let pending: Promise<void> | null = null;

  async function check() {
    started = now();
    try {
      firewall = await read();
      error = null;
    } catch (cause) {
      console.error('[mobile] Windows Firewall check failed:', cause);
      firewall = null;
      error = (cause as Error).message;
    }
  }

  function refresh() {
    pending ??= check().finally(() => { pending = null; });
    return pending;
  }

  function current() {
    if (!pending && (started === null || now() - started >= recheckMs)) void refresh();
    return { firewall, error };
  }

  return { current, refresh };
}
