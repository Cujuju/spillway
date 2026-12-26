import type { FirewallProfile, MobileLanFirewall } from '@shared/mobileCompanion';

/** What Settings says about Windows Firewall and the LAN listener. */
export interface LanFirewallSummary {
  /** Blocked: the firewall blocks the listener on every connected network. Checking: Windows hasn't answered yet. */
  state: 'on' | 'blocked' | 'checking';
  /** Replaces the row's default help; null when the firewall changes nothing. */
  help: string | null;
  /** The Allow action adds Private-profile rules, so it helps only while Private blocks the listener or discovery. */
  canAllow: boolean;
}

/** Whom the listener serves, and what a block means for them. */
export interface FirewallAudience {
  who: string;
  blocked: string;
  undiscoverable: string;
  unknown: string;
}
export const IPHONES: FirewallAudience = {
  who: 'iPhones',
  blocked: 'Windows Firewall blocks iPhones on this network, so they connect through Tailcat or Tailscale.',
  undiscoverable: 'Windows Firewall blocks network discovery, so iPhones use the addresses they saved.',
  unknown: 'iPhones on this network may not reach Spillway directly.',
};
export const COMPUTERS: FirewallAudience = {
  who: 'other computers',
  blocked: 'Windows Firewall blocks other computers on this network.',
  undiscoverable: 'Windows Firewall hides this computer from the others looking for it. A sign-in link still works.',
  unknown: 'Other computers on this network may not reach this one.',
};

/** The Allow action's rules cover the Private profile only. */
export const privateBlocked = ({ listenerBlocked, discoveryBlocked }: MobileLanFirewall) =>
  listenerBlocked.includes('private') || discoveryBlocked.includes('private');
const list = (profiles: FirewallProfile[]) => profiles.join(' and ');
const without = (profiles: FirewallProfile[], removed: FirewallProfile[]) => profiles.filter((profile) => !removed.includes(profile));

/** `firewall` is null off Windows, before the first check, and when the check failed (`error` says why). */
export function lanFirewallSummary(firewall: MobileLanFirewall | null, error: string | null, windows: boolean, audience = IPHONES): LanFirewallSummary {
  if (!firewall) {
    if (error) return { state: 'on', help: `${error} ${audience.unknown}`, canAllow: false };
    return windows ? { state: 'checking', help: 'Checking Windows Firewall…', canAllow: false } : { state: 'on', help: null, canAllow: false };
  }
  const { connected, listenerBlocked, discoveryBlocked } = firewall;
  const canAllow = privateBlocked(firewall);
  const allowed = without(connected, listenerBlocked);
  const blocked = without(connected, allowed);
  if (!connected.length) return { state: 'on', help: null, canAllow };
  if (!allowed.length) {
    const help = !listenerBlocked.includes('private')
      ? `Windows Firewall lets ${audience.who} in only on private networks, and this PC is on a ${list(blocked)} network. Set the network to Private in Windows Settings.`
      : `${audience.blocked} Allow Spillway on private networks.`;
    return { state: 'blocked', help, canAllow };
  }
  const parts: string[] = [];
  if (blocked.length) parts.push(`On ${list(allowed)} networks, ${audience.who} connect directly. Windows Firewall blocks them on ${list(blocked)} networks.`);
  if (allowed.some((profile) => discoveryBlocked.includes(profile))) {
    parts.push(audience.undiscoverable);
  }
  return { state: 'on', help: parts.length ? parts.join(' ') : null, canAllow };
}

/** Whether the summary is worth showing before anyone looks for it. */
export const firewallNeedsAction = ({ state, help, canAllow }: LanFirewallSummary) => help !== null && (state === 'blocked' || canAllow);
