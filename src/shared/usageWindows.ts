import type { Credential, HistorySample, LimitWindow, UsageSnapshot, WindowSummary } from './types';

/** Providers whose proxy merges response headers with older lookups cannot share one credential timestamp across windows. */
const MERGED_WINDOW_PROVIDERS: ReadonlySet<string> = new Set(['claude', 'codex']);

export function windowObservationMs(credential: Credential, window: LimitWindow): number {
  if (window.observedAt) return Date.parse(window.observedAt);
  if (MERGED_WINDOW_PROVIDERS.has(credential.provider) || !credential.observedAt) return NaN;
  return Date.parse(credential.observedAt);
}

/**
 * When a window next resets, once its reset at `resetAt` is past `now`. Fixed-cadence windows
 * reset every `durationMs`; others restart on next use, so null.
 */
export function nextResetAfter(w: Pick<LimitWindow, 'durationMs' | 'resetCadence'>, resetAt: number, now: number): number | null {
  if (w.resetCadence !== 'fixed' || !w.durationMs) return null;
  const periods = Math.floor((now - resetAt) / w.durationMs) + 1;
  return resetAt + periods * w.durationMs;
}

/**
 * A window past its reset holds no usage. The proxy keeps reporting the old value until it
 * observes the account again, so readers roll it to zero themselves.
 */
export function rollWindow(w: LimitWindow, now: number): LimitWindow {
  if (!w.resetsAt || Date.parse(w.resetsAt) > now) return w;
  const next = nextResetAfter(w, Date.parse(w.resetsAt), now);
  return {
    ...w,
    usedPercent: w.usedPercent === null ? null : 0,
    resetsAt: next === null ? null : new Date(next).toISOString(),
    status: w.status === null ? null : 'allowed',
  };
}

/** Rolls every window whose reset has passed; returns `snapshot` itself when none has. */
export function rollPastResets(snapshot: UsageSnapshot, now: number): UsageSnapshot {
  let changed = false;
  const credentials = snapshot.credentials.map((c) => {
    const windows = c.windows.map((w) => rollWindow(w, now));
    if (windows.every((w, i) => w === c.windows[i])) return c;
    changed = true;
    return { ...c, windows };
  });
  return changed ? { ...snapshot, credentials } : snapshot;
}

/** One settled history point per 5 min is finer than any weekly-chart pixel and keeps 14 days near 4k points. */
export const HISTORY_SAMPLE_SPACING_MS = 5 * 60_000;

/** A gap over two reading intervals (one failed lookup allowed) means the app missed time. */
const MISSED_GAP_READINGS = 2;

/** Longest gap between readings that still counts as watching. Stored readings are a sample spacing apart, so the wider interval holds for both. */
export const missedReadingGapMs = (refreshMs: number): number => MISSED_GAP_READINGS * Math.max(refreshMs, HISTORY_SAMPLE_SPACING_MS);

/** Readings of one reset differ by request latency (seconds; Codex up to 3 s seen). Any later window resets at least 5 hours on. */
export const RESET_READING_TOLERANCE_MS = 60_000;

/** True when two reset readings name the same window; the one contract for window identity. */
export function sameReset(a: number, b: number): boolean {
  return Math.abs(a - b) <= RESET_READING_TOLERANCE_MS;
}

/** True when `b` is in a later window than `a`: it reports a different reset, or none after `a`'s reset passed. */
export function resetBetween(a: HistorySample, b: HistorySample, id: string, key: string): boolean {
  const resetAt = a.resets?.[id]?.[key];
  if (resetAt === undefined) return false;
  const nextResetAt = b.resets?.[id]?.[key];
  return nextResetAt === undefined ? resetAt <= Date.parse(b.at) : !sameReset(resetAt, nextResetAt);
}

/** Percent of one window used between two samples, or null when either lacks it. After a reset, all of `b` is new use. */
export function consumedBetween(a: HistorySample, b: HistorySample, id: string, key: string): number | null {
  const before = a.used[id]?.[key];
  const after = b.used[id]?.[key];
  if (before === undefined || after === undefined) return null;
  // Without a recorded reset, a drop is a reset in old samples or a source correction, not use.
  return resetBetween(a, b, id, key) ? after : Math.max(0, after - before);
}

/** When a summarised window stops counting: its reset, or earlier when a new window replaced it. */
export const windowEnd = (s: WindowSummary): number => s.endedAt ?? s.resetAt;

const FULL_PERCENT = 100;
const SCOPE_SEPARATOR = ' · ';

const scopePrefix = (label: string): string | null => {
  const idx = label.lastIndexOf(SCOPE_SEPARATOR);
  return idx > 0 ? label.slice(0, idx) : null;
};

/** Spent: rejected by the provider or at its full limit. */
export const isWindowExhausted = (w: LimitWindow): boolean =>
  w.status === 'rejected' || (w.usedPercent !== null && w.usedPercent >= FULL_PERCENT);

/** Providers whose scoped windows are independent model-family pools, not subsets of an account-wide weekly quota. */
const INDEPENDENT_SCOPE_PROVIDERS: ReadonlySet<string> = new Set(['antigravity', 'antigravity-cli', 'gemini', 'gemini-cli']);
/** Scoped windows that remain usable after subscription quota runs out (pay-as-you-go / extra spend). */
const EXTRA_SPEND_KEYS: ReadonlySet<string> = new Set(['overage', 'spend']);

/** True when a scoped window's quota is independent of account-wide limits (e.g. Antigravity/Gemini pools or overage spend). */
export const isIndependentScopedWindow = (key: string, provider?: string): boolean =>
  (provider !== undefined && INDEPENDENT_SCOPE_PROVIDERS.has(provider))
  || key.startsWith('ag_')
  || EXTRA_SPEND_KEYS.has(key);

/**
 * Exhausted window capping `target`, or null:
 * a longer exhausted window in the same scope, or an exhausted account-wide window at least as long as a dependent scoped window.
 */
export function exhaustedBlocker(target: LimitWindow, windows: readonly LimitWindow[], provider?: string): LimitWindow | null {
  if (target.durationMs === null) return null;
  const targetScope = target.scoped ? scopePrefix(target.label) : null;
  const blockableByAccountWide = target.scoped && !isIndependentScopedWindow(target.key, provider);
  for (const other of windows) {
    if (other.key === target.key || other.durationMs === null || !isWindowExhausted(other)) continue;
    if (other.scoped === target.scoped) {
      if (other.durationMs <= target.durationMs) continue;
      if (target.scoped && (!targetScope || scopePrefix(other.label) !== targetScope)) continue;
      return other;
    }
    if (blockableByAccountWide && !other.scoped && other.durationMs >= target.durationMs) return other;
  }
  return null;
}

/** Minimum lead time before the prior reset to count as an early provider reset. */
const MIN_EARLY_RESET_MS = 10 * 60_000;
/** Minimum prior usage to count an in-place reset to exact 0% (exceeds Claude's 1% header/lookup rounding bounce). */
const IN_PLACE_ZERO_MIN_USED = 2;
/** Minimum usage drop for an in-place reset when usage already ticked up above 0% before the next poll (exceeds Antigravity's ~2% in-flight reservation refunds). */
const IN_PLACE_DROP_MIN_DELTA = 5;

export interface EarlyReset {
  detectedAt: number;
  previousResetAt: number;
  newResetAt: number;
  aheadByMs: number;
  /** Usage % immediately before the reset, when observed. */
  previousUsedPercent?: number;
  /** Usage % immediately after the reset, when observed. */
  newUsedPercent?: number;
  /** True when usage reset without moving `resetsAt` (same reset timestamp or cleared to null on an idle on_use window). */
  inPlace?: boolean;
}

function usagePair(prevUsed: number | undefined, nextUsed: number | undefined | null): Pick<EarlyReset, 'previousUsedPercent' | 'newUsedPercent'> {
  return {
    ...(typeof prevUsed === 'number' && Number.isFinite(prevUsed) ? { previousUsedPercent: prevUsed } : {}),
    ...(typeof nextUsed === 'number' && Number.isFinite(nextUsed) ? { newUsedPercent: nextUsed } : {}),
  };
}

function isInPlaceUsageReset(prevUsed: number | undefined, nextUsed: number | undefined | null): boolean {
  if (prevUsed === undefined || nextUsed === undefined || nextUsed === null) return false;
  const clampedPrev = Math.min(FULL_PERCENT, prevUsed);
  if (nextUsed === 0 && clampedPrev >= IN_PLACE_ZERO_MIN_USED) return true;
  return clampedPrev - nextUsed >= IN_PLACE_DROP_MIN_DELTA;
}

/** Early provider reset that opened the window ending at `currentResetsAt`, or null. The live reading, fetched at `readAt`, is timed like the sample it becomes. */
export function earlyResetFor(
  history: readonly HistorySample[],
  id: string,
  key: string,
  currentResetsAt: string | null,
  readAt: number,
  now: number,
  currentUsedPercent?: number | null,
): EarlyReset | null {
  if (!currentResetsAt) {
    // An idle on_use window whose prior active reset was still well in the future may clear `resetsAt` to null on an early reset.
    if (currentUsedPercent !== undefined && currentUsedPercent !== null && currentUsedPercent > 0) return null;
    for (let i = history.length - 1; i >= 0; i--) {
      const prev = history[i]!;
      const next = history[i + 1];
      const prevReset = prev.resets?.[id]?.[key];
      if (prevReset === undefined) continue;
      if (prevReset <= now) return null;
      const detectedAt = next ? Date.parse(next.at) : readAt;
      const aheadByMs = prevReset - detectedAt;
      if (aheadByMs < MIN_EARLY_RESET_MS) return null;
      const prevUsed = prev.used[id]?.[key];
      const nextUsed = next ? next.used[id]?.[key] : (currentUsedPercent ?? 0);
      if (!isInPlaceUsageReset(prevUsed, nextUsed)) return null;
      return { detectedAt, previousResetAt: prevReset, newResetAt: prevReset, aheadByMs, ...usagePair(prevUsed, nextUsed), inPlace: true };
    }
    return null;
  }
  let windowResetAt = Date.parse(currentResetsAt);
  for (let i = history.length - 1; i >= 0; i--) {
    const prev = history[i]!;
    const next = history[i + 1];
    const prevReset = prev.resets?.[id]?.[key];
    const nextReset = next ? next.resets?.[id]?.[key] : windowResetAt;
    if (prevReset === undefined || nextReset === undefined) continue;
    if (!sameReset(nextReset, windowResetAt)) return null;
    // Follow small reading shifts too, so they can't add up past the tolerance.
    windowResetAt = prevReset;
    if (sameReset(prevReset, nextReset)) {
      const detectedAt = next ? Date.parse(next.at) : readAt;
      const aheadByMs = prevReset - detectedAt;
      if (aheadByMs >= MIN_EARLY_RESET_MS) {
        const prevUsed = prev.used[id]?.[key];
        const nextUsed = next ? next.used[id]?.[key] : currentUsedPercent;
        if (isInPlaceUsageReset(prevUsed, nextUsed)) {
          return { detectedAt, previousResetAt: prevReset, newResetAt: nextReset, aheadByMs, ...usagePair(prevUsed, nextUsed), inPlace: true };
        }
      }
      continue;
    }
    // Live window changed after its old reset passed: rolled locally or on time. A real early reset reached history first (5-min refresh, 10-min lead).
    if (!next && prevReset <= now) return null;
    const detectedAt = next ? Date.parse(next.at) : readAt;
    const aheadByMs = prevReset - detectedAt;
    // Reached its scheduled reset, used or idle: the current window opened on time.
    if (aheadByMs < MIN_EARLY_RESET_MS) return null;
    // An unused window is provisional: idle windows report `now + duration`, which moves every reading. Nothing reset.
    const prevUsed = prev.used[id]?.[key];
    if (!((prevUsed ?? 0) > 0)) continue;
    const nextUsed = next ? next.used[id]?.[key] : currentUsedPercent;
    return { detectedAt, previousResetAt: prevReset, newResetAt: nextReset, aheadByMs, ...usagePair(prevUsed, nextUsed) };
  }
  return null;
}
