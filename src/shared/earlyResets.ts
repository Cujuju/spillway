import { maskEmails } from './privacy';
import { providerLabel } from './trayValues';
import { sameReset } from './usageWindows';

/** Maximum number of dismissed early resets retained per instance. */
export const MAX_DISMISSED_EARLY_RESETS = 50;
/** Maximum recorded early resets retained for cross-machine sync and recent-reset history. */
export const MAX_RECORDED_EARLY_RESETS = 50;
/** Retention horizon for recent early-reset records (matches quota history). */
export const EARLY_RESET_HISTORY_RETENTION_MS = 14 * 24 * 60 * 60_000;

/** Maximum early-reset items carried inside one Live Activity / APNs alert payload. */
export const MAX_EARLY_RESET_ALERT_ITEMS = 8;

/** Tolerance for matching an in-place early reset's `detectedAt` across linked machines polling at different cadences. */
export const IN_PLACE_DETECTED_TOLERANCE_MS = 30 * 60_000;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** APNs collapse bucket for moved-reset alerts (matches `sameReset` 10-minute tolerance). */
const COLLAPSE_RESET_BUCKET_MS = 10 * MINUTE_MS;
/** APNs collapse bucket for in-place alerts across machines polling at different cadences. */
const COLLAPSE_IN_PLACE_BUCKET_MS = HOUR_MS;
const FULL_PERCENT = 100;
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** Remaining-quota recovery label (e.g. `15% → 100%`) when both pre- and post-reset usage were observed. */
export function earlyResetRecoveryText(previousUsedPercent?: number, newUsedPercent?: number): string | null {
  if (typeof previousUsedPercent !== 'number' || !Number.isFinite(previousUsedPercent)) return null;
  if (typeof newUsedPercent !== 'number' || !Number.isFinite(newUsedPercent)) return null;
  const beforeRem = Math.max(0, Math.min(FULL_PERCENT, Math.round(FULL_PERCENT - previousUsedPercent)));
  const afterRem = Math.max(0, Math.min(FULL_PERCENT, Math.round(FULL_PERCENT - newUsedPercent)));
  return afterRem > beforeRem ? `${beforeRem}% → ${afterRem}%` : null;
}

function shortHashHex(value: string): string {
  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** Deterministic cross-machine APNs collapse ID so multiple desktops paired to one phone collapse into a single alert. */
export function earlyResetCollapseId(alert: EarlyResetAlert): string {
  const sorted = [...alert.items].sort((a, b) =>
    a.provider.localeCompare(b.provider) || a.accountKey.localeCompare(b.accountKey) || a.windowKey.localeCompare(b.windowKey),
  );
  const first = sorted[0];
  if (!first) return `er-${Math.floor(alert.detectedAt)}`;
  const prov = first.provider.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12) || 'p';
  const acct = first.accountKey.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8) || shortHashHex(first.accountKey);
  const win = shortHashHex(first.windowKey);
  const bucket = first.inPlace
    ? Math.round((first.detectedAt ?? alert.detectedAt * 1000) / COLLAPSE_IN_PLACE_BUCKET_MS)
    : Math.round(first.resetAt / COLLAPSE_RESET_BUCKET_MS);
  const suffix = sorted.length > 1 ? `-${sorted.length}` : '';
  return `er-${prov}-${acct}-${win}-${bucket}${suffix}`;
}

/** User-facing window label with Antigravity Gemini disambiguated from Claude & GPT. */
export function earlyResetWindowLabel(provider: string, windowKey: string, label: string): string {
  const masked = maskEmails(label);
  if (provider === 'antigravity' && (windowKey === 'ag_summary:gemini-weekly' || windowKey === 'ag_summary:gemini-5h')) {
    return /^gemini\b/i.test(masked) ? masked : `Gemini · ${masked}`;
  }
  return masked;
}

export interface EarlyResetKey {
  provider: string;
  /** Cross-machine stable account key (SHA-256 of provider+email, or local credential hash fallback). */
  accountKey: string;
  windowKey: string;
  /** New window reset timestamp in Unix ms (compared with `sameReset` tolerance). */
  resetAt: number;
  /** Detection timestamp in Unix ms; distinguishes multiple in-place resets sharing the same `resetAt`. */
  detectedAt?: number;
  /** True when the reset cleared usage without moving `resetsAt`. */
  inPlace?: boolean;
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
  detectedAt?: number;
  inPlace?: boolean;
  dismissedAt?: number;
}

export interface ActiveEarlyReset {
  provider: string;
  accountKey: string;
  credentialId: string;
  accountId: string;
  /** Masked account label shown when a provider has multiple accounts. */
  accountLabel?: string;
  windowKey: string;
  label: string;
  detectedAt: number;
  previousResetAt: number;
  newResetAt: number;
  aheadByMs: number;
  previousUsedPercent?: number;
  newUsedPercent?: number;
  inPlace?: boolean;
}

/** Cross-machine portable early-reset record synced across linked instances and retained after dismissal. */
export interface RecordedEarlyReset {
  provider: string;
  accountKey: string;
  accountLabel?: string;
  windowKey: string;
  label: string;
  detectedAt: number;
  previousResetAt: number;
  newResetAt: number;
  aheadByMs: number;
  previousUsedPercent?: number;
  newUsedPercent?: number;
  inPlace?: boolean;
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
    && typeof v.resetAt === 'number' && Number.isFinite(v.resetAt) && v.resetAt > 0
    && (v.detectedAt === undefined || (typeof v.detectedAt === 'number' && Number.isFinite(v.detectedAt) && v.detectedAt > 0))
    && (v.inPlace === undefined || typeof v.inPlace === 'boolean');
}

export function isValidEarlyResetDismissal(value: unknown): value is EarlyResetDismissal {
  if (!isValidEarlyResetKey(value)) return false;
  const { dismissedAt } = value as Partial<EarlyResetDismissal>;
  return typeof dismissedAt === 'number' && Number.isFinite(dismissedAt) && dismissedAt > 0;
}

export function isValidRecordedEarlyReset(value: unknown): value is RecordedEarlyReset {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v.provider === 'string' && v.provider.length > 0 && v.provider.length <= 64
    && typeof v.accountKey === 'string' && v.accountKey.length > 0 && v.accountKey.length <= 128
    && typeof v.windowKey === 'string' && v.windowKey.length > 0 && v.windowKey.length <= 128
    && typeof v.label === 'string' && v.label.length > 0 && v.label.length <= 160
    && (v.accountLabel === undefined || (typeof v.accountLabel === 'string' && v.accountLabel.length <= 160))
    && typeof v.detectedAt === 'number' && Number.isFinite(v.detectedAt) && v.detectedAt > 0
    && typeof v.previousResetAt === 'number' && Number.isFinite(v.previousResetAt) && v.previousResetAt > 0
    && typeof v.newResetAt === 'number' && Number.isFinite(v.newResetAt) && v.newResetAt > 0
    && typeof v.aheadByMs === 'number' && Number.isFinite(v.aheadByMs) && v.aheadByMs > 0
    && (v.previousUsedPercent === undefined || (typeof v.previousUsedPercent === 'number' && Number.isFinite(v.previousUsedPercent)))
    && (v.newUsedPercent === undefined || (typeof v.newUsedPercent === 'number' && Number.isFinite(v.newUsedPercent)))
    && (v.inPlace === undefined || typeof v.inPlace === 'boolean');
}

function recordKey(r: RecordedEarlyReset): EarlyResetKey {
  return {
    provider: r.provider, accountKey: r.accountKey, windowKey: r.windowKey, resetAt: r.newResetAt,
    ...(r.inPlace ? { detectedAt: r.detectedAt, inPlace: true } : {}),
  };
}

/** Commutative, idempotent union of recorded early resets, pruned by retention and cap; returns only newly retained entries. */
export function mergeRecordedEarlyResets(
  existing: readonly RecordedEarlyReset[],
  incoming: readonly RecordedEarlyReset[],
  now = Date.now(),
  limit = MAX_RECORDED_EARLY_RESETS,
): { merged: RecordedEarlyReset[]; added: RecordedEarlyReset[] } {
  const cutoff = now - EARLY_RESET_HISTORY_RETENTION_MS;
  const out = existing.filter((e) => isValidRecordedEarlyReset(e) && e.detectedAt >= cutoff);
  const added: RecordedEarlyReset[] = [];
  for (const entry of incoming) {
    if (!isValidRecordedEarlyReset(entry) || entry.detectedAt < cutoff) continue;
    if (out.some((item) => sameEarlyReset(recordKey(item), recordKey(entry)))) continue;
    out.push(entry);
    added.push(entry);
  }
  out.sort((a, b) => a.detectedAt - b.detectedAt);
  const merged = out.length > limit ? out.slice(-limit) : out;
  const kept = new Set(merged);
  return { merged, added: added.filter((entry) => kept.has(entry)) };
}

function sameEventTime(a: Pick<EarlyResetKey, 'detectedAt' | 'inPlace'>, b: Pick<EarlyResetKey, 'detectedAt' | 'inPlace'>): boolean {
  if (!a.inPlace && !b.inPlace) return true;
  if (a.detectedAt === undefined || b.detectedAt === undefined) return true;
  return Math.abs(a.detectedAt - b.detectedAt) <= IN_PLACE_DETECTED_TOLERANCE_MS;
}

export function sameEarlyReset(a: EarlyResetKey, b: EarlyResetKey): boolean {
  return a.provider === b.provider
    && a.windowKey === b.windowKey
    && a.accountKey === b.accountKey
    && sameReset(a.resetAt, b.resetAt)
    && sameEventTime(a, b);
}

/** True when any stored dismissal matches the early reset (by cross-machine key or optional fallback IDs). */
export function isEarlyResetDismissed(
  dismissals: readonly EarlyResetDismissal[],
  candidate: {
    provider: string;
    accountKey?: string;
    fallbackKeys?: readonly string[];
    windowKey: string;
    resetAt: number;
    detectedAt?: number;
    inPlace?: boolean;
  },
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
    && sameReset(d.resetAt, candidate.resetAt)
    && sameEventTime(d, candidate),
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
  const kept = new Set(merged);
  return { merged, added: added.filter((entry) => kept.has(entry)) };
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
      { provider: existing.provider, accountKey: existing.accountKey, windowKey: existing.windowKey, resetAt: existing.newResetAt, detectedAt: existing.detectedAt, inPlace: existing.inPlace },
      { provider: r.provider, accountKey: r.accountKey, windowKey: r.windowKey, resetAt: r.newResetAt, detectedAt: r.detectedAt, inPlace: r.inPlace },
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
    ...(r.inPlace ? { detectedAt: r.detectedAt, inPlace: true } : {}),
  }));
  const targetLabel = (r: Pick<ActiveEarlyReset, 'accountLabel' | 'label'>) => {
    const win = maskEmails(r.label);
    const acct = r.accountLabel ? maskEmails(r.accountLabel).trim() : '';
    return acct ? `${acct} · ${win}` : win;
  };
  const detectedAt = Math.max(...shown.map((r) => r.detectedAt)) / 1000;
  if (shown.length === 1) {
    const only = shown[0]!;
    const recovery = earlyResetRecoveryText(only.previousUsedPercent, only.newUsedPercent);
    const target = targetLabel(only);
    return {
      title: `${providerLabel(only.provider)} reset early`,
      body: recovery
        ? `${target} restored ${recovery} (${compactAhead(only.aheadByMs)} early)`
        : `${target} reset ${compactAhead(only.aheadByMs)} early`,
      detectedAt,
      items,
    };
  }
  const parts = shown.slice(0, 3).map((r) => {
    const recovery = earlyResetRecoveryText(r.previousUsedPercent, r.newUsedPercent);
    const target = targetLabel(r);
    return recovery
      ? `${providerLabel(r.provider)} ${target} (${recovery}, ${compactAhead(r.aheadByMs)} early)`
      : `${providerLabel(r.provider)} ${target} (${compactAhead(r.aheadByMs)} early)`;
  });
  const extra = deduped.length > 3 ? ` +${deduped.length - 3} more` : '';
  return {
    title: `${deduped.length} early resets`,
    body: `${parts.join(' · ')}${extra}`,
    detectedAt,
    items,
  };
}
