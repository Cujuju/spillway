import type { MobileProviderQuota, MobileSnapshot } from './mobileCompanion';
import { providerLabel } from './trayValues';

export const DEFAULT_ACTIVITY_RELAY_URL = 'https://spillway.cujuju.foo/v1/activity';

export interface QuotaActivityContent {
  providers: { name: string; provider?: string; readings: { label: string; remaining: number | null }[] }[];
  quotaTime: number | null;
}

/** The phone's ID (a UUID) for the desktop it registered with; push-started activities carry it back. */
export const ACTIVITY_ORIGIN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export const quotaRowID = (row: Pick<MobileProviderQuota, 'provider' | 'id'>) => row.id ?? row.provider;
export const quotaWindowID = (provider: string, window: string) => JSON.stringify([provider, window]);

/** Accepts an HTTPS relay endpoint without embedded credentials or fragments. */
export function normalizeActivityRelayUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return null;
    return url.toString();
  } catch { return null; }
}

/** The phone and the push sender must publish the same windows and timestamp. */
export function quotaActivityContent(
  snapshot: Pick<MobileSnapshot, 'providerQuotaPools' | 'quotaAt'>,
  hidden: readonly string[],
): QuotaActivityContent {
  const providers = (snapshot.providerQuotaPools ?? []).flatMap((row) => {
    const readings = row.columns.filter(({ label }) => !hidden.includes(quotaWindowID(quotaRowID(row), label))).map(({ label, pool }) => {
      const remaining = pool?.remaining;
      return { label, remaining: remaining !== undefined && Number.isFinite(remaining) ? Math.max(0, Math.min(100, remaining)) : null };
    });
    return readings.length ? [{ name: row.label ?? providerLabel(row.provider), provider: row.provider, readings }] : [];
  });
  const milliseconds = Date.parse(snapshot.quotaAt ?? '');
  return { providers, quotaTime: Number.isFinite(milliseconds) ? milliseconds / 1000 : null };
}
