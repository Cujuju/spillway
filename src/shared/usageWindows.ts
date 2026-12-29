import type { Credential, HistorySample, LimitWindow, UsageSnapshot, WindowLastReset, WindowSummary } from './types';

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
  if (resetBetween(a, b, id, key)) return after;
  // Unambiguous in-place reset (e.g. 85% → 10%): count post-reset consumption without mistaking small transient dips for resets.
  if (!isExtraSpendWindow(key) && !isStaleObservation(a.observed?.[id]?.[key], b.observed?.[id]?.[key])
    && !planChanged(samplePlan(a, id, key), samplePlan(b, id, key)) && isDefiniteInPlaceReset(before, after)) {
    return after;
  }
  return Math.max(0, after - before);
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

/** True when a window tracks pay-as-you-go spend caps rather than provider subscription quota. */
export const isExtraSpendWindow = (key: string): boolean => EXTRA_SPEND_KEYS.has(key);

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
/** Lower 0% reset floor when a sibling account on the same provider already had an unambiguous early reset. */
const IN_PLACE_CORROBORATED_ZERO_MIN_USED = 1;
/** Post-reset usage ceiling for near-zero drops when one small request landed before the poll. */
const IN_PLACE_NEAR_ZERO_MAX_USED = 1;
/** Minimum drop for a near-zero in-place reset (exceeds Antigravity's ~2% in-flight reservation refunds). */
const IN_PLACE_NEAR_ZERO_MIN_DELTA = 3;
/** Minimum usage drop for an in-place reset when usage already climbed above 1% before the next poll. */
const IN_PLACE_DROP_MIN_DELTA = 5;
/** Drop threshold for analytics (summaries/consumption) so transient mid-window poll dips (e.g. 81%→70%→82%) never split windows. */
const IN_PLACE_DEFINITE_DROP_MIN_DELTA = 20;
/** Max elapsed time for a transient mid-window poll dip to rebound back to its pre-dip usage. */
const TRANSIENT_DIP_REBOUND_MS = 30 * 60_000;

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

export function isStaleObservation(prevObs: number | undefined, nextObs: number | undefined | null): boolean {
  return typeof prevObs === 'number' && typeof nextObs === 'number'
    && Number.isFinite(prevObs) && Number.isFinite(nextObs) && nextObs < prevObs;
}

export function planChanged(prevPlan: string | undefined, nextPlan: string | undefined | null): boolean {
  return typeof prevPlan === 'string' && typeof nextPlan === 'string' && prevPlan !== nextPlan;
}

/** Plan signature associated with `(id, key)` in `sample`, honoring per-window overrides from stale carry-forward. */
export function samplePlan(sample: HistorySample | undefined, id: string, key: string): string | undefined {
  const override = sample?.windowPlans?.[id]?.[key];
  if (override !== undefined) return override || undefined;
  return sample?.plans?.[id];
}

/** Drops samples for `(id, key)` whose `observedAt` regressed below an earlier reading so stale data never becomes a baseline. */
function monotonicHistory(history: readonly HistorySample[], id: string, key: string): { samples: HistorySample[]; maxObs: number } {
  const samples: HistorySample[] = [];
  let maxObs = -Infinity;
  for (const sample of history) {
    const obs = sample.observed?.[id]?.[key];
    if (typeof obs === 'number' && Number.isFinite(obs)) {
      if (obs < maxObs) continue;
      maxObs = obs;
    }
    samples.push(sample);
  }
  return { samples, maxObs };
}

/** True when `sample` is a valid post-detection rebound within `TRANSIENT_DIP_REBOUND_MS` on the same reset. */
function isReboundSample(
  sample: HistorySample,
  id: string,
  key: string,
  afterAt: number,
  resetAt: number,
  targetPrev: number,
  afterObs?: number | null,
): boolean {
  const laterAt = Date.parse(sample.at);
  if (laterAt <= afterAt || laterAt - afterAt > TRANSIENT_DIP_REBOUND_MS) return false;
  const laterObs = sample.observed?.[id]?.[key];
  const minObs = typeof afterObs === 'number' && Number.isFinite(afterObs) ? Math.min(afterAt, afterObs) : afterAt;
  if (typeof laterObs === 'number' && Number.isFinite(laterObs) && laterObs <= minObs) return false;
  const laterReset = sample.resets?.[id]?.[key];
  const laterUsed = sample.used[id]?.[key];
  return laterReset !== undefined && sameReset(laterReset, resetAt) && laterUsed !== undefined && laterUsed >= targetPrev;
}

/** True when any subsequent sample within `TRANSIENT_DIP_REBOUND_MS` after `afterAt` on the same reset rebounds to `>= targetPrev`. */
function hasReboundAfter(
  samples: readonly HistorySample[],
  startIdx: number,
  id: string,
  key: string,
  afterAt: number,
  resetAt: number,
  targetPrev: number,
  afterObs?: number | null,
): boolean {
  for (let j = startIdx; j < samples.length; j++) {
    const later = samples[j]!;
    const laterAt = Date.parse(later.at);
    if (laterAt <= afterAt) continue;
    if (laterAt - afterAt > TRANSIENT_DIP_REBOUND_MS) break;
    if (isReboundSample(later, id, key, afterAt, resetAt, targetPrev, afterObs)) return true;
  }
  return false;
}

/** True when the final sample in `samples` is the first qualifying rebound for an earlier non-zero dip and must survive compaction. */
export function isFirstReboundSample(samples: readonly HistorySample[]): boolean {
  if (samples.length < 3) return false;
  const last = samples.at(-1)!;
  const lastAt = Date.parse(last.at);
  for (const [id, wins] of Object.entries(last.used)) {
    for (const key of Object.keys(wins)) {
      const lastReset = last.resets?.[id]?.[key];
      if (lastReset === undefined) continue;
      // Use the same monotonic per-window chain as `earlyResetFor` so stale readings cannot hide a dip from compaction.
      const { samples: clean } = monotonicHistory(samples, id, key);
      if (clean.at(-1) !== last) continue;
      const cleanLastIdx = clean.length - 1;
      for (let dipIdx = cleanLastIdx - 1; dipIdx >= 1; dipIdx--) {
        const dip = clean[dipIdx]!;
        const dipAt = Date.parse(dip.at);
        if (lastAt - dipAt > TRANSIENT_DIP_REBOUND_MS) break;
        const dipReset = dip.resets?.[id]?.[key];
        if (dipReset === undefined) continue;
        if (!sameReset(dipReset, lastReset)) break;
        const dipUsed = dip.used[id]?.[key];
        if (dipUsed === undefined || dipUsed <= 0) continue;
        let prevIdx = dipIdx - 1;
        while (prevIdx >= 0 && clean[prevIdx]!.resets?.[id]?.[key] === undefined) prevIdx--;
        if (prevIdx < 0) continue;
        const prev = clean[prevIdx]!;
        const prevReset = prev.resets?.[id]?.[key];
        const prevUsed = prev.used[id]?.[key];
        if (prevReset === undefined || !sameReset(prevReset, dipReset)) continue;
        if (planChanged(samplePlan(prev, id, key), samplePlan(dip, id, key))) continue;
        if (!isInPlaceUsageReset(prevUsed, dipUsed)) continue;
        const targetPrev = Math.min(FULL_PERCENT, prevUsed!);
        const dipObs = dip.observed?.[id]?.[key];
        if (!isReboundSample(last, id, key, dipAt, dipReset, targetPrev, dipObs)) continue;
        let alreadyRebounded = false;
        for (let k = dipIdx + 1; k < cleanLastIdx; k++) {
          if (isReboundSample(clean[k]!, id, key, dipAt, dipReset, targetPrev, dipObs)) {
            alreadyRebounded = true;
            break;
          }
        }
        if (!alreadyRebounded) return true;
      }
    }
  }
  return false;
}

/** True when local history shows a reading at/after `candidate.detectedAt` rebounding back to pre-dip usage. */
export function isReboundedDipInHistory(
  history: readonly HistorySample[],
  id: string,
  key: string,
  candidate: { detectedAt: number; newResetAt: number; previousUsedPercent?: number; newUsedPercent?: number; inPlace?: boolean },
): boolean {
  if (!candidate.inPlace || typeof candidate.previousUsedPercent !== 'number') return false;
  if (candidate.newUsedPercent === undefined || candidate.newUsedPercent <= 0) return false;
  const targetPrev = Math.min(FULL_PERCENT, candidate.previousUsedPercent);
  const { samples } = monotonicHistory(history, id, key);
  return hasReboundAfter(samples, 0, id, key, candidate.detectedAt, candidate.newResetAt, targetPrev);
}

export function isInPlaceUsageReset(prevUsed: number | undefined, nextUsed: number | undefined | null, corroborated = false): boolean {
  if (prevUsed === undefined || nextUsed === undefined || nextUsed === null) return false;
  const clampedPrev = Math.min(FULL_PERCENT, prevUsed);
  const zeroMin = corroborated ? IN_PLACE_CORROBORATED_ZERO_MIN_USED : IN_PLACE_ZERO_MIN_USED;
  if (nextUsed === 0 && clampedPrev >= zeroMin) return true;
  if (nextUsed < IN_PLACE_NEAR_ZERO_MAX_USED && clampedPrev - nextUsed >= IN_PLACE_NEAR_ZERO_MIN_DELTA) return true;
  return clampedPrev - nextUsed >= IN_PLACE_DROP_MIN_DELTA;
}

/** Converts a proxy-reported `lastReset` watermark into an `EarlyReset` when it applies to the current window. */
export function earlyResetFromWatermark(
  watermark: WindowLastReset | null | undefined,
  currentResetsAt: string | null,
  now: number,
  corroborated = false,
): EarlyReset | null {
  if (!watermark?.previousResetAt) return null;
  const detectedAt = Date.parse(watermark.detectedAt);
  const prevReset = Date.parse(watermark.previousResetAt);
  if (!Number.isFinite(detectedAt) || !Number.isFinite(prevReset)) return null;
  const aheadByMs = prevReset - detectedAt;
  if (aheadByMs < MIN_EARLY_RESET_MS) return null;
  const wmNewReset = watermark.newResetAt ? Date.parse(watermark.newResetAt) : NaN;
  const curReset = currentResetsAt ? Date.parse(currentResetsAt) : NaN;
  if (Number.isFinite(curReset)) {
    const targetReset = Number.isFinite(wmNewReset) ? wmNewReset : prevReset;
    if (!sameReset(targetReset, curReset)) return null;
  } else if (prevReset <= now) {
    return null;
  }
  const prevUsed = watermark.previousUsedPercent ?? undefined;
  const nextUsed = watermark.newUsedPercent;
  const movedReset = Number.isFinite(wmNewReset) && !sameReset(prevReset, wmNewReset);
  if (movedReset) {
    if (!((prevUsed ?? 0) > 0)) return null;
    return { detectedAt, previousResetAt: prevReset, newResetAt: wmNewReset, aheadByMs, ...usagePair(prevUsed, nextUsed) };
  }
  if (!isInPlaceUsageReset(prevUsed, nextUsed, corroborated)) return null;
  const effectiveNewReset = Number.isFinite(wmNewReset) ? wmNewReset : (Number.isFinite(curReset) ? curReset : prevReset);
  return { detectedAt, previousResetAt: prevReset, newResetAt: effectiveNewReset, aheadByMs, ...usagePair(prevUsed, nextUsed), inPlace: true };
}

/** Stricter in-place reset test for analytics/summaries that cannot inspect a subsequent rebound sample. */
export function isDefiniteInPlaceReset(prevUsed: number | undefined, nextUsed: number | undefined | null): boolean {
  if (prevUsed === undefined || nextUsed === undefined || nextUsed === null) return false;
  const clampedPrev = Math.min(FULL_PERCENT, prevUsed);
  if (nextUsed === 0 && clampedPrev >= IN_PLACE_ZERO_MIN_USED) return true;
  return clampedPrev - nextUsed >= IN_PLACE_DEFINITE_DROP_MIN_DELTA;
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
  currentObservedAt?: number | null,
  currentPlan?: string | null,
  corroborated = false,
): EarlyReset | null {
  const { samples, maxObs } = monotonicHistory(history, id, key);
  const liveIsStale = typeof currentObservedAt === 'number' && Number.isFinite(currentObservedAt) && currentObservedAt < maxObs;
  if (!currentResetsAt) {
    // An idle on_use window whose prior active reset was still well in the future may clear `resetsAt` to null on an early reset.
    if (liveIsStale) return null;
    if (currentUsedPercent !== undefined && currentUsedPercent !== null && currentUsedPercent > 0) return null;
    let clearedAfter = {
      at: readAt,
      used: currentUsedPercent ?? 0,
      obs: currentObservedAt ?? undefined,
      plan: currentPlan ?? undefined,
    };
    for (let i = samples.length - 1; i >= 0; i--) {
      const prev = samples[i]!;
      const prevReset = prev.resets?.[id]?.[key];
      const prevUsed = prev.used[id]?.[key];
      if (prevReset === undefined) {
        if (prevUsed !== undefined) {
          clearedAfter = {
            at: Date.parse(prev.at),
            used: prevUsed,
            obs: prev.observed?.[id]?.[key],
            plan: samplePlan(prev, id, key),
          };
        }
        continue;
      }
      if (prevReset <= now) return null;
      if (isStaleObservation(prev.observed?.[id]?.[key], clearedAfter.obs)) return null;
      if (planChanged(samplePlan(prev, id, key), clearedAfter.plan)) return null;
      const aheadByMs = prevReset - clearedAfter.at;
      if (aheadByMs < MIN_EARLY_RESET_MS) return null;
      if (!isInPlaceUsageReset(prevUsed, clearedAfter.used, corroborated)) return null;
      return { detectedAt: clearedAfter.at, previousResetAt: prevReset, newResetAt: prevReset, aheadByMs, ...usagePair(prevUsed, clearedAfter.used), inPlace: true };
    }
    return null;
  }
  let windowResetAt = Date.parse(currentResetsAt);
  type Cursor = { at: number; resetAt: number; used: number | undefined | null; obs: number | undefined | null; plan: string | undefined | null; isLive: boolean };
  let after: Cursor | null = liveIsStale
    ? null
    : {
      at: readAt,
      resetAt: windowResetAt,
      used: currentUsedPercent,
      obs: currentObservedAt,
      plan: currentPlan,
      isLive: true,
    };
  // Tracks an explicit idle `on_use` sample (used=0, resetsAt=null) so reopening preserves the original reset event identity.
  let explicitIdle: { at: number; used: number; obs: number | undefined; plan: string | undefined } | null = null;
  for (let i = samples.length - 1; i >= 0; i--) {
    const prev = samples[i]!;
    const prevReset = prev.resets?.[id]?.[key];
    const prevAt = Date.parse(prev.at);
    const prevUsed = prev.used[id]?.[key];
    const prevObs = prev.observed?.[id]?.[key];
    const prevPlan = samplePlan(prev, id, key);
    if (prevReset === undefined) {
      if (prevUsed === 0) {
        explicitIdle = { at: prevAt, used: prevUsed, obs: prevObs, plan: prevPlan };
      }
      continue;
    }
    if (!after) {
      if (!sameReset(prevReset, windowResetAt)) return null;
      windowResetAt = prevReset;
      after = { at: prevAt, resetAt: prevReset, used: prevUsed, obs: prevObs, plan: prevPlan, isLive: false };
      explicitIdle = null;
      continue;
    }
    if (!sameReset(after.resetAt, windowResetAt)) return null;
    // Follow small reading shifts too, so they can't add up past the tolerance.
    windowResetAt = prevReset;
    if (explicitIdle) {
      if (prevReset <= now) return null;
      const aheadByMs = prevReset - explicitIdle.at;
      if (aheadByMs < MIN_EARLY_RESET_MS) return null;
      if (!planChanged(prevPlan, explicitIdle.plan) && isInPlaceUsageReset(prevUsed, explicitIdle.used, corroborated)) {
        return { detectedAt: explicitIdle.at, previousResetAt: prevReset, newResetAt: prevReset, aheadByMs, ...usagePair(prevUsed, explicitIdle.used), inPlace: true };
      }
      return null;
    }
    if (sameReset(prevReset, after.resetAt)) {
      const targetPrev = typeof prevUsed === 'number' ? Math.min(FULL_PERCENT, prevUsed) : null;
      const minLiveObs = typeof after.obs === 'number' && Number.isFinite(after.obs) ? Math.min(after.at, after.obs) : after.at;
      const livePostdates = !(typeof currentObservedAt === 'number' && Number.isFinite(currentObservedAt) && currentObservedAt <= minLiveObs);
      const liveRebounded = targetPrev !== null && !liveIsStale && livePostdates && typeof currentUsedPercent === 'number'
        && readAt > after.at && readAt - after.at <= TRANSIENT_DIP_REBOUND_MS && currentUsedPercent >= targetPrev;
      const reboundedDip = targetPrev !== null && typeof after.used === 'number' && after.used > 0
        && (liveRebounded || hasReboundAfter(samples, i + 1, id, key, after.at, after.resetAt, targetPrev, after.obs));
      if (!reboundedDip && !planChanged(prevPlan, after.plan)) {
        const aheadByMs = prevReset - after.at;
        if (aheadByMs >= MIN_EARLY_RESET_MS && isInPlaceUsageReset(prevUsed, after.used, corroborated)) {
          return { detectedAt: after.at, previousResetAt: prevReset, newResetAt: after.resetAt, aheadByMs, ...usagePair(prevUsed, after.used), inPlace: true };
        }
      }
      after = { at: prevAt, resetAt: prevReset, used: prevUsed, obs: prevObs, plan: prevPlan, isLive: false };
      continue;
    }
    // Live window changed after its old reset passed: rolled locally or on time. A real early reset reached history first (5-min refresh, 10-min lead).
    if (after.isLive && prevReset <= now) return null;
    const aheadByMs = prevReset - after.at;
    // Reached its scheduled reset, used or idle: the current window opened on time.
    if (aheadByMs < MIN_EARLY_RESET_MS) return null;
    // An unused window is provisional: idle windows report `now + duration`, which moves every reading. Nothing reset.
    if (!((prevUsed ?? 0) > 0)) {
      after = { at: prevAt, resetAt: prevReset, used: prevUsed, obs: prevObs, plan: prevPlan, isLive: false };
      continue;
    }
    return { detectedAt: after.at, previousResetAt: prevReset, newResetAt: after.resetAt, aheadByMs, ...usagePair(prevUsed, after.used) };
  }
  return null;
}
