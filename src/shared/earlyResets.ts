import { maskEmails } from './privacy';
import { providerLabel } from './trayValues';
import { sameReset } from './usageWindows';

/** Maximum number of dismissed early resets retained per instance. */
export const MAX_DISMISSED_EARLY_RESETS = 50;

/** Maximum early-reset items carried inside one Live Activity / APNs alert payload. */
export const MAX_EARLY_RESET_ALERT_ITEMS = 8;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export interface EarlyResetKey {
  provider: string;
  /** Cross-machine stable account key (SHA-256 of provider+email, or local credential hash fallback). */
  accountKey: string;
  windowKey: string;
  /** New window reset timestamp in Unix ms (compared with `sameReset` tolerance). */
  resetAt: number;
}

export interface EarlyResetDismissal extends EarlyResetKey {
  dismissedAt: number;
}

/** Input accepted when dismissing from a UI, phone, or linked instance. */
export interface EarlyResetDismissalInput {
  provider: string;
  accountKey?: string;
  credentialId?: string;
  windowKey: string;
  resetAt: number;
  dismissedAt?: number;
}

export interface ActiveEarlyReset {
  provider: string;
  accountKey: string;
  credentialId: string;
  accountId: string;
  windowKey: string;
  label: string;
  detectedAt: number;
  previousResetAt: number;
  newResetAt: number;
  aheadByMs: number;
}

/** Compact early-reset alert embedded in iOS Live Activity state and APNs push payloads. */
export interface EarlyResetAlert {
  title: string;
  body: string;
  /** Unix seconds of the most recently detected early reset in `items`. */
  detectedAt: number;
  items: EarlyResetKey[];
}

export function isValidEarlyResetKey(value: unknown): value is EarlyResetKey {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Partial<EarlyResetKey>;
  return typeof v.provider === 'string' && v.provider.length > 0 && v.provider.length <= 64
    && typeof v.accountKey === 'string' && v.accountKey.length > 0 && v.accountKey.length <= 128
    && typeof v.windowKey === 'string' && v.windowKey.length > 0 && v.windowKey.length <= 128
    && typeof v.resetAt === 'number' && Number.isFinite(v.resetAt) && v.resetAt > 0;
}

export function isValidEarlyResetDismissal(value: unknown): value is EarlyResetDismissal {
  if (!isValidEarlyResetKey(value)) return false;
  const { dismissedAt } = value as Partial<EarlyResetDismissal>;
  return typeof dismissedAt === 'number' && Number.isFinite(dismissedAt) && dismissedAt > 0;
}

export function sameEarlyReset(a: EarlyResetKey, b: EarlyResetKey): boolean {
  return a.provider === b.provider
    && a.windowKey === b.windowKey
    && a.accountKey === b.accountKey
    && sameReset(a.resetAt, b.resetAt);
}

/** True when any stored dismissal matches the early reset (by cross-machine key or optional fallback IDs). */
export function isEarlyResetDismissed(
  dismissals: readonly EarlyResetDismissal[],
  candidate: { provider: string; accountKey?: string; fallbackKeys?: readonly string[]; windowKey: string; resetAt: number },
): boolean {
  const keys = new Set<string>();
  if (candidate.accountKey) keys.add(candidate.accountKey);
  if (candidate.fallbackKeys) {
    for (const k of candidate.fallbackKeys) if (k) keys.add(k);
  }
  if (!keys.size) return false;
  return dismissals.some((d) =>
    d.provider === candidate.provider
    && d.windowKey === candidate.windowKey
    && keys.has(d.accountKey)
    && sameReset(d.resetAt, candidate.resetAt),
  );
}

/** Commutative, idempotent union of early-reset dismissals, capped to the newest entries. */
export function mergeEarlyResetDismissals(
  existing: readonly EarlyResetDismissal[],
  incoming: readonly EarlyResetDismissal[],
  limit = MAX_DISMISSED_EARLY_RESETS,
): { merged: EarlyResetDismissal[]; added: EarlyResetDismissal[] } {
  const out = [...existing];
  const added: EarlyResetDismissal[] = [];
  for (const entry of incoming) {
    if (!isValidEarlyResetDismissal(entry)) continue;
    const match = out.find((item) => sameEarlyReset(item, entry));
    if (match) continue;
    out.push(entry);
    added.push(entry);
  }
  out.sort((a, b) => a.dismissedAt - b.dismissedAt);
  const merged = out.length > limit ? out.slice(-limit) : out;
  return { merged, added };
}

function compactAhead(ms: number): string {
  const mins = Math.max(1, Math.round(ms / MINUTE_MS));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(ms / HOUR_MS);
  if (hours < 24) {
    const remMins = Math.round((ms % HOUR_MS) / MINUTE_MS);
    return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  }
  const days = Math.floor(ms / DAY_MS);
  const remHours = Math.round((ms % DAY_MS) / HOUR_MS);
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

/** Formats active undismissed early resets into a single alert for Live Activity and APNs push notifications. */
export function buildEarlyResetAlert(resets: readonly ActiveEarlyReset[]): EarlyResetAlert | null {
  if (!resets.length) return null;
  const deduped: ActiveEarlyReset[] = [];
  for (const r of resets) {
    if (!deduped.some((existing) => sameEarlyReset(
      { provider: existing.provider, accountKey: existing.accountKey, windowKey: existing.windowKey, resetAt: existing.newResetAt },
      { provider: r.provider, accountKey: r.accountKey, windowKey: r.windowKey, resetAt: r.newResetAt },
    ))) {
      deduped.push(r);
    }
  }
  const shown = deduped.slice(0, MAX_EARLY_RESET_ALERT_ITEMS);
  const items: EarlyResetKey[] = shown.map((r) => ({
    provider: r.provider,
    accountKey: r.accountKey,
    windowKey: r.windowKey,
    resetAt: r.newResetAt,
  }));
  const detectedAt = Math.max(...shown.map((r) => r.detectedAt)) / 1000;
  if (shown.length === 1) {
    const only = shown[0]!;
    return {
      title: `${providerLabel(only.provider)} reset early`,
      body: `${maskEmails(only.label)} reset ${compactAhead(only.aheadByMs)} ahead of schedule`,
      detectedAt,
      items,
    };
  }
  const parts = shown.slice(0, 3).map((r) => `${providerLabel(r.provider)} ${maskEmails(r.label)} (${compactAhead(r.aheadByMs)} early)`);
  const extra = deduped.length > 3 ? ` +${deduped.length - 3} more` : '';
  return {
    title: `${deduped.length} early resets`,
    body: `${parts.join(' · ')}${extra}`,
    detectedAt,
    items,
  };
}
