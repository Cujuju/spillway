import type { BuildInfo } from './buildInfo';
import type { EarlyResetDismissal, EarlyResetDismissalInput } from './earlyResets';
import type { ActivityBucket, LimitWindow, ProxyState, ResetCreditOutcome, ResetCredits } from './types';

export const MOBILE_INVITE_HEADER = 'x-spillway-pairing-code';
export const MOBILE_CONFIRM_PATH = '/v1/pairing/confirm';
export const MOBILE_PAIRING_LINK_BASE = 'https://spillway.cujuju.foo/pair';
export const MOBILE_TAILSCALE_PORT = 8443;
export const MOBILE_UI_PATH = '/v1/ui';
export const MOBILE_UI_HAVE_PARAM = 'have';
export interface MobileUIBundle { javascript: string; stylesheet: string }
/** Bundle fields are omitted when the request's `have` equals `version`. */
export interface MobileUIReply extends Partial<MobileUIBundle> { version: string }

export const MOBILE_PATH = '/v1/overview';
/** The phone's per-request limit; mirrors `RequestTimeout` in mobile/transport/transport.go. */
export const MOBILE_REQUEST_TIMEOUT_MS = 15_000;
/** Longest the desktop waits on a worker-bound snapshot input: a third of the phone's limit, leaving the rest for a fresh Tailcat tunnel, TLS and the reply. */
export const MOBILE_INPUT_DEADLINE_MS = MOBILE_REQUEST_TIMEOUT_MS / 3;
export const MOBILE_RESET_CREDIT_PATH = '/v1/reset-credit';
export interface MobileResetCreditRequest { desktopId: string; accountId: string; grantId?: string }
export type MobileResetCreditReply = { outcome: ResetCreditOutcome } | { error: string };
export const MOBILE_LINK_PATH = '/v1/link';
export const MOBILE_DISMISS_EARLY_RESETS_PATH = '/v1/early-resets/dismiss';
export interface MobileDismissEarlyResetsRequest { items: EarlyResetDismissalInput[] }
export type MobileDismissEarlyResetsReply = { dismissed: EarlyResetDismissal[] } | { error: string };
export const MOBILE_PUSH_TOKEN_PATH = '/v1/push-token';
export interface MobilePushTokenRequest { token: string | null; sandbox?: boolean }
/** A sign-in link from the Spillway to add, for the desktop that receives it. */
export interface MobileLinkRequest { link: string }
/** `problems`: machines it couldn't be linked to; null while the desktop is still linking them. */
export interface MobileLinkResult { label: string; problems: string[] | null }
export type MobileLinkReply = MobileLinkResult | { error: string };
export const MOBILE_RANGES = ['24h', '7d', '30d', '90d'] as const;
export type MobileRange = (typeof MOBILE_RANGES)[number];
export const MOBILE_DEFAULT_RANGE: MobileRange = '7d';

export const MOBILE_DESKTOP_NAME_MAX = 64;
export type MobileTransport = 'tailcat' | 'tailscale' | 'simulator';
/** Phones try the LAN route first, then `transport`. Codes and snapshots without `lan` use `transport` only. */
export interface MobilePairing {
  version: 1;
  transport: MobileTransport;
  address: string;
  token: string;
  deviceId?: string;
  name?: string;
  lan?: MobileLan;
}

/** Hosts in a LAN route; the phone finds the desktop over mDNS when they change, so a few cover it. */
export const MOBILE_LAN_HOSTS_MAX = 4;
export const MOBILE_LAN_PIN = /^[0-9a-f]{64}$/;
/** The desktop's LAN TLS listener: SHA-256 of its certificate (DER), its port, and IPv4 addresses for networks that block mDNS. */
export interface MobileLan {
  pin: string;
  port: number;
  hosts: string[];
}

/** Validate the LAN host's IPv4 list before including it in a pairing code or snapshot. */
export function mobileLanHosts(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  for (const host of value) {
    if (typeof host !== 'string') return null;
    const octets = host.split('.');
    if (octets.length !== 4 || !octets.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)) return null;
  }
  return [...new Set(value)].slice(0, MOBILE_LAN_HOSTS_MAX);
}

export interface MobilePairingCode {
  code: string;
  deviceId: string;
}

export interface MobilePhone {
  id: string;
  pairedAt: number;
  transport: MobileTransport;
}

export type FirewallProfile = 'domain' | 'private' | 'public';
/** Windows Firewall's inbound verdict for the LAN listener's binary, per profile. */
export interface MobileLanFirewall {
  /** Profiles of the networks connected now. */
  connected: FirewallProfile[];
  /** Profiles (all three evaluated) whose firewall blocks TCP to the listener port. */
  listenerBlocked: FirewallProfile[];
  /** Profiles whose firewall blocks mDNS (UDP 5353) to the binary. */
  discoveryBlocked: FirewallProfile[];
}

export interface MobileServerStatus {
  url: string | null;
  tailcatReady: boolean;
  tailcatStarting: boolean;
  tailcatError: string | null;
  simulatorPairing: string | null;
  phones: MobilePhone[];
  legacyAccess: boolean;
  /** The LAN listener; null while stopped. Undiscoverable means mDNS couldn't start, so phones use saved addresses. */
  lan: { discoverable: boolean; firewall: MobileLanFirewall | null; firewallError: string | null } | null;
  lanError: string | null;
}
export interface MobileAccount {
  id?: string;
  provider: string;
  label: string;
  plan: string | null;
  resetCredits?: ResetCredits | null;
  windows: (Pick<LimitWindow, 'key' | 'label' | 'usedPercent' | 'resetsAt' | 'status' | 'scoped'> & {
    capped?: boolean;
    /** Null when the provider gives no length; absent from desktops that predate it. */
    durationMs?: LimitWindow['durationMs'];
  })[];
}
export interface MobileActivityAccount {
  authIndex: string;
  provider: string;
  label: string;
}
export interface MobileQuotaPool {
  remaining: number;
  accounts: number;
}

export interface MobileProviderQuota {
  provider: string;
  id?: string;
  label?: string;
  columns: { label: string; pool: MobileQuotaPool | null; capped?: boolean }[];
}

export type MobileSeriesTuple = readonly [number, number];

export interface MobileQuotaMarker {
  t: number;
  provider: string;
  accountId: string;
  /** Cross-machine stable account key, matching `dismissedEarlyResets`. */
  accountKey?: string;
  /** Masked account label shown when a provider has multiple accounts. */
  accountLabel?: string;
  windowKey: string;
  label: string;
  aheadByMs: number;
  newResetAt: number;
  previousUsedPercent?: number;
  newUsedPercent?: number;
  inPlace?: boolean;
}

export interface MobilePoolLineGraph {
  id: string;
  provider: string;
  scoped: boolean;
  label: string;
  durationMs: number | null;
  windowKeys: string[];
  remaining: number;
  past: MobileSeriesTuple[];
  future: MobileSeriesTuple[];
  drain: MobileSeriesTuple[];
}

export type MobilePastTimelineEntry =
  | { kind: 'window'; from: number; to: number; peak: number; exhaustedAt: number | null; endedAt: number | null; firstSampleAt: number; lastSampleAt: number }
  | { kind: 'idle'; from: number; to: number; trackedMs: number };

export interface MobileAccountWindowGraph {
  key: string;
  label: string;
  durationMs: number | null;
  past: MobileSeriesTuple[];
  pastTimeline?: MobilePastTimelineEntry[];
}

export interface MobileAccountGraph {
  id: string;
  provider: string;
  label: string;
  plan: string | null;
  windows: MobileAccountWindowGraph[];
}

export interface MobileQuotaGraphs {
  now: number;
  drainLookbackHours: number;
  forecastHours: number;
  maxGapMs: number;
  durations: { value: string; label: string; durationMs: number }[];
  pools: MobilePoolLineGraph[];
  accounts: MobileAccountGraph[];
  earlyResets: MobileQuotaMarker[];
}

/** The Spillway instance that answered. The phone caches it to identify a pairing while unreachable. */
export interface MobileDesktopInfo extends Pick<BuildInfo, 'version' | 'build' | 'modified'> {
  /** Product name: Spillway, or Spillway Dev for the dev build. */
  app: string;
  dev: boolean;
  /** Host name label, as pairing codes name the desktop. */
  machine: string;
  /** When the asking phone paired; null for the legacy shared key. */
  pairedAt: number | null;
}

/** A snapshot part the desktop could not read within MOBILE_INPUT_DEADLINE_MS: `stale` carries its last reading, started at `at`; `unavailable` had none. */
export type MobilePartDelay = { state: 'stale'; at: number } | { state: 'unavailable' };

/** One gauge ring on Apple Watch. `left` is percent left; null when the provider hasn't reported it. */
export interface WatchReading {
  label: string;
  left: number | null;
  exhausted: boolean;
  /** True when a longer exhausted window (e.g. weekly) makes this reading unusable. */
  capped?: boolean;
  /** Hex fill, blended as desktop limit bars are. */
  color: string;
  /** Unix seconds. */
  resetsAt: number | null;
}

export interface WatchPool {
  id: string;
  provider: string;
  name: string;
  color: string;
  /** The provider's accounts pooled, shortest window first. */
  readings: WatchReading[];
  accounts: { id: string; label: string; readings: WatchReading[] }[];
}

/** What the iPhone forwards to its Apple Watch app. Mirrored by `WatchQuota` in mobile/ios/Shared/WatchQuota.swift. */
export interface WatchQuota {
  /** Unix seconds. */
  quotaAt: number | null;
  colors: Record<'background' | 'card' | 'track' | 'text' | 'secondary' | 'critical', string>;
  pools: WatchPool[];
}

export interface MobileSnapshot {
  /** Per-launch ID of the desktop that served this snapshot. */
  desktopId?: string;
  desktop?: MobileDesktopInfo;
  fetchedAt: number;
  quotaAt: string | null;
  proxyState: ProxyState;
  accounts: MobileAccount[];
  providerQuotaPools?: MobileProviderQuota[];
  watch?: WatchQuota;
  quotaGraphs?: MobileQuotaGraphs;
  theme: string;
  /** Phone UIs from before `coordinates` look this up themselves. */
  zipCode: string;
  /** The ZIP's point in the Census table; absent for a blank or unknown ZIP, and from desktops that predate it. */
  coordinates?: { latitude: number; longitude: number };
  timeZone: string;
  span: { from: number; to: number };
  buckets: ActivityBucket[];
  activityAccounts?: MobileActivityAccount[];
  olderActivity: 'off' | 'included' | 'partial' | 'unavailable';
  /** Parts sent stale or missing because the desktop was busy; absent when every part is current. */
  delayed?: { activity?: MobilePartDelay; olderActivity?: MobilePartDelay; poolEstimates?: MobilePartDelay };
  /** Keeps a phone's LAN route current, and gives it to pairings made before LAN routes. */
  lan?: MobileLan;
  /** Synced early-reset dismissals from this desktop and its linked instances. */
  dismissedEarlyResets?: EarlyResetDismissal[];
}

export function encodeMobilePairing(pairing: MobilePairing): string {
  const bytes = new TextEncoder().encode(JSON.stringify(pairing));
  const base64 = btoa(String.fromCharCode(...bytes));
  return 'spillway1.' + base64.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function mobilePairingUrl(code: string): string {
  return `${MOBILE_PAIRING_LINK_BASE}#${code}`;
}

/** An HTTPS Serve origin on the tailnet. Funnel is unnecessary. */
export function tailscaleOrigin(value: string): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.ts.net') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    return url.origin;
  } catch { return null; }
}
