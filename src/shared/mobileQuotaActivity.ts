import type { EarlyResetAlert } from './earlyResets';
import type { MobileAccount, MobileProviderQuota, MobileSnapshot } from './mobileCompanion';
import { providerLabel } from './trayValues';

export const DEFAULT_ACTIVITY_RELAY_URL = 'https://spillway.cujuju.foo/v1/activity';
export const MAX_PROVIDER_ORDER = 64;
export const DASHBOARD_POOLS_SECTION = 'pools';
export const DASHBOARD_WEEKLY_GRAPH_SECTION = 'graph:weekly';
export const DASHBOARD_FIVE_HOUR_GRAPH_SECTION = 'graph:5h';
export const MAX_DASHBOARD_SECTIONS = 80;
export const MAX_COLLAPSED_GRAPHS = 16;
const PROVIDER_SECTION_PREFIX = 'provider:';

export type QuotaActivityStyle = 'bars' | 'bands';
export const DEFAULT_ACTIVITY_STYLE: QuotaActivityStyle = 'bars';
export const normalizeActivityStyle = (value: unknown): QuotaActivityStyle => value === 'bands' ? 'bands' : 'bars';

export interface MobileDisplayOrder {
  providers: string[];
  accounts: Record<string, string[]>;
  poolStyle?: QuotaActivityStyle;
  accountStyle?: QuotaActivityStyle;
  sections?: string[];
  collapsedGraphs?: string[];
}

export const EMPTY_DISPLAY_ORDER: MobileDisplayOrder = { providers: [], accounts: {} };

export interface QuotaActivityContent {
  providers: { name: string; provider?: string; readings: { label: string; remaining: number | null; capped?: boolean }[] }[];
  quotaTime: number | null;
  style?: QuotaActivityStyle;
  /** Prominent early-reset alert; replaces the regular live view on iOS until acknowledged. */
  earlyReset?: EarlyResetAlert;
}

/** The phone's ID (a UUID) for the desktop it registered with; push-started activities carry it back. */
export const ACTIVITY_ORIGIN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export const quotaRowID = (row: Pick<MobileProviderQuota, 'provider' | 'id'>) => row.id ?? row.provider;
export const quotaWindowID = (provider: string, window: string) => JSON.stringify([provider, window]);
export const accountOrderKey = (account: Pick<MobileAccount, 'id' | 'label'>) => account.id ?? account.label;

function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function normalizeDisplayOrder(value: unknown): MobileDisplayOrder {
  if (!value || typeof value !== 'object') return EMPTY_DISPLAY_ORDER;
  const raw = value as Partial<Record<keyof MobileDisplayOrder, unknown>>;
  const providers = uniqueStrings(raw.providers).slice(0, MAX_PROVIDER_ORDER);
  const sections = uniqueStrings(raw.sections).slice(0, MAX_DASHBOARD_SECTIONS);
  const collapsedGraphs = uniqueStrings(raw.collapsedGraphs).slice(0, MAX_COLLAPSED_GRAPHS);
  const accounts: Record<string, string[]> = {};
  if (raw.accounts && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts)) {
    for (const [provider, ids] of Object.entries(raw.accounts as Record<string, unknown>)) {
      if (!provider) continue;
      const list = uniqueStrings(ids);
      if (list.length) accounts[provider] = list;
    }
  }
  const poolStyle = raw.poolStyle === 'bars' || raw.poolStyle === 'bands' ? raw.poolStyle : undefined;
  const accountStyle = raw.accountStyle === 'bars' || raw.accountStyle === 'bands' ? raw.accountStyle : undefined;
  return {
    providers,
    accounts,
    ...(poolStyle ? { poolStyle } : {}),
    ...(accountStyle ? { accountStyle } : {}),
    ...(sections.length ? { sections } : {}),
    ...(collapsedGraphs.length ? { collapsedGraphs } : {}),
  };
}

export function providerSectionId(provider: string): string {
  return PROVIDER_SECTION_PREFIX + provider;
}

export function sectionProviderId(section: string): string | null {
  return section.startsWith(PROVIDER_SECTION_PREFIX) ? section.slice(PROVIDER_SECTION_PREFIX.length) || null : null;
}

export function defaultDashboardSections(providers: readonly string[], hasWeeklyGraph: boolean, hasFiveHourGraph: boolean): string[] {
  return [
    DASHBOARD_POOLS_SECTION,
    ...(hasWeeklyGraph ? [DASHBOARD_WEEKLY_GRAPH_SECTION] : []),
    ...(hasFiveHourGraph ? [DASHBOARD_FIVE_HOUR_GRAPH_SECTION] : []),
    ...providers.map(providerSectionId),
  ];
}

export function orderDashboardSections(available: readonly string[], saved?: readonly string[]): string[] {
  return orderProviders([...new Set(available)], saved);
}

export function providersFromSections(sections: readonly string[]): string[] {
  return [...new Set(sections.map(sectionProviderId).filter((id) => id !== null))];
}

/** Saved providers first, then remaining providers in their default order. */
export function orderProviders(defaultIds: readonly string[], saved?: readonly string[]): string[] {
  if (!saved?.length) return [...defaultIds];
  const known = new Set(defaultIds);
  const placed = new Set<string>();
  const out: string[] = [];
  for (const id of saved) {
    if (!known.has(id) || placed.has(id)) continue;
    placed.add(id);
    out.push(id);
  }
  for (const id of defaultIds) if (!placed.has(id)) out.push(id);
  return out;
}

/** Saved accounts first (matching stable `id` or legacy `label`), then remaining accounts in default order. */
export function orderAccounts<T extends Pick<MobileAccount, 'id' | 'label'>>(accounts: readonly T[], saved?: readonly string[]): T[] {
  if (!saved?.length || accounts.length <= 1) return [...accounts];
  const rank = new Map<string, number>();
  saved.forEach((key, index) => { if (!rank.has(key)) rank.set(key, index); });
  const keyRank = (account: T) => rank.get(accountOrderKey(account)) ?? rank.get(account.label) ?? Infinity;
  return accounts
    .map((account, index) => ({ account, index, order: keyRank(account) }))
    .sort((a, b) => a.order - b.order || a.index - b.index)
    .map(({ account }) => account);
}

/** Orders pool rows by provider while preserving split-provider sub-row order. */
export function orderProviderQuotaPools<T extends Pick<MobileProviderQuota, 'provider'>>(
  rows: readonly T[],
  providerOrder?: readonly string[],
): T[] {
  if (!providerOrder?.length || rows.length <= 1) return [...rows];
  const providers = [...new Set(rows.map((row) => row.provider))];
  const ordered = orderProviders(providers, providerOrder);
  return ordered.flatMap((provider) => rows.filter((row) => row.provider === provider));
}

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

/** The phone and the push sender must publish the same windows, order, style, and timestamp. */
export function quotaActivityContent(
  snapshot: Pick<MobileSnapshot, 'providerQuotaPools' | 'quotaAt'>,
  hidden: readonly string[],
  providerOrder?: readonly string[],
  style?: QuotaActivityStyle,
  earlyReset?: EarlyResetAlert | null,
): QuotaActivityContent {
  const orderedRows = orderProviderQuotaPools(snapshot.providerQuotaPools ?? [], providerOrder);
  const providers = orderedRows.flatMap((row) => {
    const readings = row.columns.filter(({ label }) => !hidden.includes(quotaWindowID(quotaRowID(row), label))).map(({ label, pool, capped }) => {
      const remaining = pool?.remaining;
      return {
        label,
        remaining: capped ? 0 : remaining !== undefined && Number.isFinite(remaining) ? Math.max(0, Math.min(100, remaining)) : null,
        ...(capped ? { capped: true } : {}),
      };
    });
    return readings.length ? [{ name: row.label ?? providerLabel(row.provider), provider: row.provider, readings }] : [];
  });
  const milliseconds = Date.parse(snapshot.quotaAt ?? '');
  return {
    providers,
    quotaTime: Number.isFinite(milliseconds) ? milliseconds / 1000 : null,
    ...(style === 'bands' ? { style } : {}),
    ...(earlyReset ? { earlyReset } : {}),
  };
}
