import type { ActivityBucket, LimitWindow, ProxyState } from './types';

export const MOBILE_PATH = '/v1/overview';
export const MOBILE_RANGES = ['24h', '7d', '30d', '90d'] as const;
export type MobileRange = (typeof MOBILE_RANGES)[number];
export const MOBILE_DEFAULT_RANGE: MobileRange = '7d';

export type MobileTransport = 'tailcat' | 'tailscale' | 'simulator';
export interface MobilePairing {
  version: 1;
  transport: MobileTransport;
  address: string;
  token: string;
}
export interface MobileServerStatus {
  url: string | null;
  tailcatPairing: string | null;
  tailcatStarting: boolean;
  tailcatError: string | null;
  simulatorPairing: string | null;
}
export interface MobileAccount {
  provider: string;
  label: string;
  plan: string | null;
  windows: Pick<LimitWindow, 'label' | 'usedPercent' | 'resetsAt' | 'status' | 'scoped'>[];
}
export interface MobileQuotaPool {
  remaining: number;
  accounts: number;
}

export interface MobileQuotaWindows {
  fiveHour: MobileQuotaPool | null;
  weekly: MobileQuotaPool | null;
}

export interface MobileProviderQuota {
  provider: string;
  columns: { label: string; pool: MobileQuotaPool | null }[];
}

export interface MobileSnapshot {
  fetchedAt: number;
  quotaAt: string | null;
  proxyState: ProxyState;
  accounts: MobileAccount[];
  quotaPools?: MobileQuotaWindows;
  providerQuotaPools?: MobileProviderQuota[];
  theme: string;
  zipCode: string;
  timeZone: string;
  span: { from: number; to: number };
  buckets: ActivityBucket[];
  olderActivity: 'off' | 'included' | 'partial' | 'unavailable';
}

export function encodeMobilePairing(pairing: MobilePairing): string {
  return 'spillway1.' + btoa(JSON.stringify(pairing)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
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
