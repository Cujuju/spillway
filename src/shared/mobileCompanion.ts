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
export const MOBILE_RESET_CREDIT_PATH = '/v1/reset-credit';
export interface MobileResetCreditRequest { desktopId: string; accountId: string; grantId?: string }
export type MobileResetCreditReply = { outcome: ResetCreditOutcome } | { error: string };
export const MOBILE_RANGES = ['24h', '7d', '30d', '90d'] as const;
export type MobileRange = (typeof MOBILE_RANGES)[number];
export const MOBILE_DEFAULT_RANGE: MobileRange = '7d';

export const MOBILE_DESKTOP_NAME_MAX = 64;
export type MobileTransport = 'tailcat' | 'tailscale' | 'simulator';
export interface MobilePairing {
  version: 1;
  transport: MobileTransport;
  address: string;
  token: string;
  deviceId?: string;
  name?: string;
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

export interface MobileServerStatus {
  url: string | null;
  tailcatReady: boolean;
  tailcatStarting: boolean;
  tailcatError: string | null;
  simulatorPairing: string | null;
  phones: MobilePhone[];
  legacyAccess: boolean;
}
export interface MobileAccount {
  id?: string;
  provider: string;
  label: string;
  plan: string | null;
  resetCredits?: ResetCredits | null;
  windows: Pick<LimitWindow, 'key' | 'label' | 'usedPercent' | 'resetsAt' | 'status' | 'scoped'>[];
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
  columns: { label: string; pool: MobileQuotaPool | null }[];
}

export type MobileSeriesTuple = readonly [number, number];

export interface MobileQuotaMarker {
  t: number;
  provider: string;
  accountId: string;
  windowKey: string;
  label: string;
  aheadByMs: number;
  newResetAt: number;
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

export interface MobileSnapshot {
  /** Per-launch ID of the desktop that served this snapshot. */
  desktopId?: string;
  fetchedAt: number;
  quotaAt: string | null;
  proxyState: ProxyState;
  accounts: MobileAccount[];
  providerQuotaPools?: MobileProviderQuota[];
  quotaGraphs?: MobileQuotaGraphs;
  theme: string;
  zipCode: string;
  timeZone: string;
  span: { from: number; to: number };
  buckets: ActivityBucket[];
  activityAccounts?: MobileActivityAccount[];
  olderActivity: 'off' | 'included' | 'partial' | 'unavailable';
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
