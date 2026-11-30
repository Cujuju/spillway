import { localDay } from '@shared/activityCounts';
import { quantile } from '@shared/activityCompare';
import { tokenCost } from '@shared/modelPrices';
import {
  FABLE_WEEKLY_SHARE_OF_SEVEN_DAY,
  isFableModel,
  windowAppliesToModel,
  windowBucket,
  type QuotaWindowEstimate,
  type QuotaWindowSummary,
} from '@shared/quotaValue';
export { planReachForCombo } from '@shared/quotaValue';
import type { HistorySample } from '@shared/types';
import { resetBetween } from '@shared/usageWindows';
import type { Db } from './activityDb';

const PERCENT_SCALE = 100;
/** Cap saturation: crossing into 100% can clamp true consumption and overstate $/100%. */
const FULL_PERCENT = 100;
/** Ignores sub-0.01% floating-point noise in repeated fractional quota readings. */
const MIN_ATOMIC_DELTA_PERCENT = 0.01;
/** Smallest fractional interval kept for median/IQR (Antigravity reports fractional percent). */
const MIN_FRACTIONAL_INTERVAL_PERCENT = 0.5;
/** Coalesces 1% integer ticks (Claude, Codex) so endpoint rounding stays bounded. */
const MIN_INTEGER_INTERVAL_PERCENT = 2;
/** Minimum total observed percent required before publishing a bucket estimate. */
const MIN_OBSERVED_PERCENT = 1;
/** Without reset timestamps (legacy samples), gaps wider than 2 hours may conceal a reset. */
const MAX_UNTRACKED_RESET_GAP_MS = 2 * 3_600_000;
/** Drops this large with the same reset timestamp are mid-window reset credits (e.g. Fable 100%→0%, 7d 100%→50%); smaller dips are transient poll jitter. */
const CREDIT_RESET_MIN_DROP_PERCENT = 20;
/** One-point quota ticks bound the error in a difference of two readings. */
const INTEGER_TICK_PERCENT = 1;
/** Allow one minute after a request finishes for quota telemetry to reflect its usage. */
const QUOTA_REPORTING_LAG_MS = 60_000;
const RATE_BOUND_RELATIVE_TOLERANCE = 1e-6;
const Q25 = 0.25;
const Q50 = 0.5;
const Q75 = 0.75;
const FABLE_WEEKLY_KEY = 'seven_day_fable';
const FABLE_FIVE_HOUR_KEY = 'five_hour_fable';

export interface QuotaCredentialContext {
  id: string; authIndex: string; provider: string; planLabel: string | null;
  windows: { key: string; durationMs: number | null; scoped: boolean }[];
}
export interface QuotaContext { samples: HistorySample[]; credentials: QuotaCredentialContext[] }
interface SpendEvent { atMs: number; settledAtMs: number; provider: string; model: string; costUsd: number | null }
interface DatedSample { atMs: number; day: string; sample: HistorySample }
type QuotaReading = DatedSample & { used: number; obsMs: number | null };
type ClaudeWeeklyReading = DatedSample & { u7: number; uF: number; obsMs: number | null };
interface CleanInterval { delta: number; usd: number }
/** Null separates polls that cannot be compared across a reset or incomplete attribution. */
type QuotaEvidence = (CleanInterval & { pendingUsd: number }) | null;
type SpendFilter = 'all' | 'non-fable-only' | 'fable-only';
interface RawRequestRow {
  at: string | null; authIndex: string | null; provider: string | null; model: string | null;
  latencyMs: number | null;
  costUsd: number | null; inputTokens: number | null; outputTokens: number | null;
  cachedTokens: number | null; cacheWriteTokens: number | null; cacheWrite1hTokens: number | null;
  cacheWriteLongTokens: number | null; tier: string | null;
}

/** First index with `events[i].atMs > targetMs` (upper bound). */
function firstAfter(events: readonly SpendEvent[], targetMs: number): number {
  let lo = 0, hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (events[mid]!.atMs <= targetMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Oldest local day held in `requests`, or null when empty. Pruning drops whole days, so every day >= this is unpruned. */
function oldestRetainedDay(db: Db): string | null {
  return (db.prepare('SELECT min(day) AS day FROM requests').get() as { day: string | null }).day;
}

/** Loads retained request costs in `[fromMs, toMs]` indexed by `authIndex` and sorted by timestamp. */
function loadSpendByAuth(db: Db, fromMs: number, toMs: number, authIndices: ReadonlySet<string>): Map<string, SpendEvent[]> {
  const byAuth = new Map<string, SpendEvent[]>();
  if (authIndices.size === 0 || fromMs > toMs) return byAuth;
  const sql = `SELECT json_extract(event, '$.at') AS at, json_extract(event, '$.authIndex') AS authIndex,
    json_extract(event, '$.provider') AS provider, coalesce(json_extract(event, '$.effectiveModel'), json_extract(event, '$.model')) AS model,
    json_extract(event, '$.latencyMs') AS latencyMs,
    json_extract(event, '$.costUsd') AS costUsd, json_extract(event, '$.inputTokens') AS inputTokens,
    json_extract(event, '$.outputTokens') AS outputTokens, json_extract(event, '$.cachedTokens') AS cachedTokens,
    json_extract(event, '$.cacheWriteTokens') AS cacheWriteTokens, json_extract(event, '$.cacheWrite1hTokens') AS cacheWrite1hTokens,
    json_extract(event, '$.cacheWriteLongTokens') AS cacheWriteLongTokens, json_extract(event, '$.tier') AS tier
    FROM requests WHERE day >= ? AND day <= ?`;
  const rows = db.prepare(sql).all(localDay(fromMs), localDay(toMs)) as RawRequestRow[];
  for (const r of rows) {
    if (!r.authIndex || !authIndices.has(r.authIndex) || !r.at || !r.provider || !r.model) continue;
    const atMs = Date.parse(r.at);
    if (!Number.isFinite(atMs) || atMs < fromMs || atMs > toMs) continue;
    const tier = r.tier === 'fast' || r.tier === 'flex' || r.tier === 'standard' ? r.tier : null;
    const costUsd = typeof r.costUsd === 'number' && Number.isFinite(r.costUsd)
      ? r.costUsd
      : tokenCost(r.provider, r.model, r.at, {
          inputTokens: r.inputTokens ?? 0, outputTokens: r.outputTokens ?? 0, cachedTokens: r.cachedTokens ?? 0,
          cacheWriteTokens: r.cacheWriteTokens ?? 0, cacheWrite1hTokens: r.cacheWrite1hTokens, cacheWriteLongTokens: r.cacheWriteLongTokens, tier,
        })?.usd ?? null;
    let list = byAuth.get(r.authIndex);
    if (!list) { list = []; byAuth.set(r.authIndex, list); }
    const durationMs = Number.isFinite(r.latencyMs) && r.latencyMs! > 0 ? r.latencyMs! : 0;
    list.push({ atMs, settledAtMs: atMs + durationMs + QUOTA_REPORTING_LAG_MS, provider: r.provider, model: r.model, costUsd });
  }
  for (const list of byAuth.values()) list.sort((a, b) => a.atMs - b.atMs);
  return byAuth;
}

/** Sums matching API spend in `(fromMs, toMs]`; splits Fable vs non-Fable when requested. */
function intervalSpend(
  events: readonly SpendEvent[],
  provider: string,
  windowKey: string,
  fromMs: number,
  toMs: number,
): { usd: number; fableUsd: number; nonFableUsd: number; unpriced: boolean } {
  let usd = 0, fableUsd = 0, nonFableUsd = 0;
  let unpriced = false;
  for (let i = firstAfter(events, fromMs); i < events.length && events[i]!.atMs <= toMs; i++) {
    const e = events[i]!;
    if (e.provider !== provider || !windowAppliesToModel(provider, windowKey, e.model)) continue;
    if (e.costUsd === null) { unpriced = true; continue; }
    usd += e.costUsd;
    if (provider === 'claude' && isFableModel(e.model)) fableUsd += e.costUsd;
    else nonFableUsd += e.costUsd;
  }
  return { usd, fableUsd, nonFableUsd, unpriced };
}

function untrackedResetGap(from: DatedSample, to: DatedSample, id: string, key: string, used: number): boolean {
  return used > 0 && from.sample.resets?.[id]?.[key] === undefined && to.atMs - from.atMs > MAX_UNTRACKED_RESET_GAP_MS;
}

function matchedSpend(spend: ReturnType<typeof intervalSpend>, filter: SpendFilter): number | null {
  if (spend.unpriced) return null;
  if (filter === 'non-fable-only') return spend.fableUsd > 0 ? null : spend.nonFableUsd;
  if (filter === 'fable-only') return spend.nonFableUsd > 0 ? null : spend.fableUsd;
  return spend.usd;
}

/** Tracks local spend that may still be missing from a reading. Readings arrive in time order. */
function pendingSpend(events: readonly SpendEvent[], provider: string, key: string, filter: SpendFilter) {
  const starts = events.filter((e): e is SpendEvent & { costUsd: number } => {
    if (e.costUsd === null || e.costUsd <= 0 || e.provider !== provider || !windowAppliesToModel(provider, key, e.model)) return false;
    const fable = provider === 'claude' && isFableModel(e.model);
    return filter === 'all' || (filter === 'fable-only' ? fable : !fable);
  });
  const settlements = [...starts].sort((a, b) => a.settledAtMs - b.settledAtMs);
  let start = 0, settlement = 0, pending = 0;
  return (atMs: number) => {
    while (start < starts.length && starts[start]!.atMs <= atMs) pending += starts[start++]!.costUsd;
    while (settlement < settlements.length && settlements[settlement]!.settledAtMs <= atMs) pending -= settlements[settlement++]!.costUsd;
    return Math.max(0, pending);
  };
}

function observedAtMs(sample: HistorySample, credId: string, windowKey: string): number | null {
  const obs = sample.observed?.[credId]?.[windowKey];
  return typeof obs === 'number' && Number.isFinite(obs) ? obs : null;
}

function readingAt(entry: DatedSample, obsMs: number | null): DatedSample & { obsMs: number | null } {
  return obsMs !== null ? { ...entry, atMs: obsMs, day: localDay(obsMs), obsMs } : { ...entry, obsMs: null };
}

/** Settled local consumption cannot exceed a block's observed quota gain plus endpoint rounding error. */
function quotaValueLowerBound(evidence: readonly QuotaEvidence[], tickPercent: number, baseline: number): number {
  const fits = (quotaPerUsd: number) => {
    let residual = 0, peak = 0;
    for (const movement of evidence) {
      if (!movement) { residual = 0; peak = 0; continue; }
      residual += movement.delta - movement.usd * quotaPerUsd;
      // The preceding peak starts the largest overrun. Pending spend may fall outside that block, which only weakens the bound.
      if (peak - residual - movement.pendingUsd * quotaPerUsd > tickPercent) return false;
      peak = Math.max(peak, residual);
    }
    return true;
  };
  // Find the largest %/$ consistent with nonnegative foreign usage.
  let high = PERCENT_SCALE / baseline;
  if (!Number.isFinite(high) || fits(high) || !fits(0)) return 0;
  let low = 0;
  const tolerance = high * RATE_BOUND_RELATIVE_TOLERANCE;
  while (high - low > tolerance) {
    const middle = (high + low) / 2;
    if (fits(middle)) low = middle;
    else high = middle;
  }
  return PERCENT_SCALE / high;
}

function summarizeIntervals(
  intervals: readonly CleanInterval[],
  unmatchedIntervals: number,
  evidence: readonly QuotaEvidence[],
  tickPercent: number,
): QuotaWindowEstimate | null {
  const observedPercent = intervals.reduce((s, iv) => s + iv.delta, 0);
  const observedUsd = intervals.reduce((s, iv) => s + iv.usd, 0);
  if (!intervals.length || observedPercent < MIN_OBSERVED_PERCENT || observedUsd <= 0) return null;
  const rates = intervals.map((iv) => (iv.usd / iv.delta) * PERCENT_SCALE).sort((a, b) => a - b);
  const pooled = (observedUsd / observedPercent) * PERCENT_SCALE;
  const median = quantile(rates, Q50);
  const lowerBound = quotaValueLowerBound(evidence, tickPercent, Math.min(pooled, median));
  return {
    usdPerFull: Math.max(pooled, lowerBound),
    medianUsdPerFull: Math.max(median, lowerBound),
    iqr: [Math.max(quantile(rates, Q25), lowerBound), Math.max(quantile(rates, Q75), lowerBound)],
    intervals: intervals.length, observedPercent, observedUsd, unmatchedIntervals,
  };
}

/** Estimates one credential window's $/100% from clean, no-reset transitions, ignoring transient poll dips. */
function estimateWindow(
  samples: readonly DatedSample[],
  cred: QuotaCredentialContext,
  windowKey: string,
  events: readonly SpendEvent[],
  oldestDay: string,
  spendFilter: SpendFilter = 'all',
): QuotaWindowEstimate | null {
  const integerTicks = cred.provider === 'claude' || cred.provider === 'codex';
  const tickPercent = integerTicks ? INTEGER_TICK_PERCENT : MIN_FRACTIONAL_INTERVAL_PERCENT;
  const pendingUsd = pendingSpend(events, cred.provider, windowKey, spendFilter);
  const evidence: QuotaEvidence[] = [];
  let anchor: QuotaReading | null = null;
  let previous: QuotaReading | null = null;
  let peakUsed = 0;
  let recovering = false;
  let runDelta = 0, runUsd = 0, unmatchedIntervals = 0;
  const intervals: CleanInterval[] = [];

  const flushRun = (minDelta: number) => {
    if (runDelta >= minDelta && runUsd > 0) intervals.push({ delta: runDelta, usd: runUsd });
    runDelta = 0; runUsd = 0;
  };

  let lastPendingAtMs = -Infinity;
  for (const entry of samples) {
    const used = entry.sample.used[cred.id]?.[windowKey];
    if (used === undefined || !Number.isFinite(used)) continue;
    const rawObsMs = observedAtMs(entry.sample, cred.id, windowKey);
    const hardReset = anchor !== null && resetBetween(anchor.sample, entry.sample, cred.id, windowKey);
    const prevResetAt = hardReset ? anchor!.sample.resets?.[cred.id]?.[windowKey] : undefined;
    // Rolled synthetic zeros keep a pre-reset observation; anchor them at the reset boundary instead.
    const rolledSynthetic = hardReset && rawObsMs !== null
      && ((prevResetAt !== undefined && rawObsMs < prevResetAt) || (anchor!.obsMs !== null && rawObsMs <= anchor!.obsMs));
    const preAnchorObs = !hardReset && anchor !== null && rawObsMs !== null && rawObsMs < anchor.atMs;
    const staleObs = rolledSynthetic || preAnchorObs
      || (rawObsMs !== null && previous !== null && previous.obsMs !== null && rawObsMs < previous.obsMs);
    const obsMs = staleObs ? null : rawObsMs;
    const syntheticAtMs = rolledSynthetic && prevResetAt !== undefined ? Math.max(prevResetAt, anchor!.atMs) : null;
    const reading: QuotaReading = syntheticAtMs !== null
      ? { ...entry, atMs: syntheticAtMs, day: localDay(syntheticAtMs), obsMs: null, used }
      : { ...readingAt(entry, obsMs), used };
    if (!anchor) { anchor = reading; previous = reading; peakUsed = used; continue; }

    // Skip duplicate cached repeats of the exact same provider observation.
    if (!hardReset && previous && obsMs !== null && previous.obsMs !== null && obsMs === previous.obsMs
      && Math.abs(used - previous.used) < MIN_ATOMIC_DELTA_PERCENT) continue;

    const prior = previous;
    previous = reading;
    if (hardReset || untrackedResetGap(anchor, reading, cred.id, windowKey, anchor.used)) {
      evidence.push(null);
      flushRun(MIN_FRACTIONAL_INTERVAL_PERCENT);
      anchor = reading; peakUsed = used; recovering = false;
      continue;
    }
    if (used < anchor.used || recovering) {
      evidence.push(null);
      if (peakUsed - used >= CREDIT_RESET_MIN_DROP_PERCENT) {
        flushRun(MIN_FRACTIONAL_INTERVAL_PERCENT);
        anchor = reading; peakUsed = used; recovering = false;
      } else if (used >= peakUsed) {
        anchor = reading; peakUsed = used; recovering = false;
      } else {
        flushRun(MIN_FRACTIONAL_INTERVAL_PERCENT);
        recovering = true;
      }
      continue;
    }
    const delta = used - anchor.used;
    const advanced = delta >= MIN_ATOMIC_DELTA_PERCENT;
    if (anchor.day < oldestDay || used >= FULL_PERCENT) {
      evidence.push(null);
      if (advanced) {
        flushRun(MIN_FRACTIONAL_INTERVAL_PERCENT);
        anchor = reading; peakUsed = used;
      }
      continue;
    }
    const spend = advanced ? intervalSpend(events, cred.provider, windowKey, anchor.atMs, reading.atMs) : null;
    if (prior) {
      // Only assert the sharing lower bound when both endpoints carry distinct provider observation timestamps.
      if (prior.obsMs !== null && reading.obsMs !== null && reading.obsMs > prior.obsMs && reading.obsMs >= lastPendingAtMs) {
        const pollDelta = used - prior.used;
        const pollSpend = (prior === anchor ? spend : null) ?? intervalSpend(events, cred.provider, windowKey, prior.obsMs, reading.obsMs);
        const usd = matchedSpend(pollSpend, spendFilter);
        lastPendingAtMs = reading.obsMs;
        evidence.push(usd === null || usd < 0 ? null : { delta: pollDelta, usd, pendingUsd: pendingUsd(reading.obsMs) });
      } else {
        evidence.push(null);
      }
    }
    if (!spend) continue;
    anchor = reading; peakUsed = Math.max(peakUsed, used);
    const matchedUsd = matchedSpend(spend, spendFilter);
    if (matchedUsd === null || matchedUsd <= 0) {
      if (!spend.unpriced && spend.usd <= 0) unmatchedIntervals += 1;
      flushRun(MIN_FRACTIONAL_INTERVAL_PERCENT);
      continue;
    }

    runDelta += delta; runUsd += matchedUsd;
    const targetDelta = Number.isInteger(used) && Number.isInteger(delta) ? MIN_INTEGER_INTERVAL_PERCENT : MIN_FRACTIONAL_INTERVAL_PERCENT;
    if (runDelta >= targetDelta) flushRun(targetDelta);
  }
  flushRun(MIN_FRACTIONAL_INTERVAL_PERCENT);
  return summarizeIntervals(intervals, unmatchedIntervals, evidence, tickPercent);
}

/**
 * Estimates Claude's non-Fable `seven_day` $/100% by subtracting Fable's exact 50% weekly coupling
 * (`netDelta = Δseven_day - 0.5 * Δseven_day_fable`) across uninterrupted runs so integer rounding cancels.
 */
function estimateClaudeSevenDayNonFable(
  samples: readonly DatedSample[],
  cred: QuotaCredentialContext,
  events: readonly SpendEvent[],
  oldestDay: string,
): QuotaWindowEstimate | null {
  const evidence: QuotaEvidence[] = [];
  const pendingUsd = pendingSpend(events, cred.provider, 'seven_day', 'non-fable-only');
  let anchor: ClaudeWeeklyReading | null = null;
  let previous: ClaudeWeeklyReading | null = null;
  let peak7 = 0, peakF = 0, recovering = false;
  let runD7 = 0, runDF = 0, runUsd = 0, unmatchedIntervals = 0;
  const intervals: CleanInterval[] = [];

  const flushRun = (minDelta: number) => {
    const net = runD7 - FABLE_WEEKLY_SHARE_OF_SEVEN_DAY * runDF;
    if (net >= minDelta && runUsd > 0) intervals.push({ delta: net, usd: runUsd });
    runD7 = 0; runDF = 0; runUsd = 0;
  };

  let lastPendingAtMs = -Infinity;
  for (const entry of samples) {
    const u7 = entry.sample.used[cred.id]?.seven_day;
    const uF = entry.sample.used[cred.id]?.[FABLE_WEEKLY_KEY];
    if (u7 === undefined || uF === undefined || !Number.isFinite(u7) || !Number.isFinite(uF)) continue;
    const rawObs7 = observedAtMs(entry.sample, cred.id, 'seven_day');
    const rawObsF = observedAtMs(entry.sample, cred.id, FABLE_WEEKLY_KEY);
    // Coupled subtraction requires both windows from the same observation instant.
    const rawObsMs = rawObs7 !== null && rawObsF !== null && rawObs7 === rawObsF ? rawObs7 : null;
    const reset7 = anchor !== null && resetBetween(anchor.sample, entry.sample, cred.id, 'seven_day');
    const resetF = anchor !== null && resetBetween(anchor.sample, entry.sample, cred.id, FABLE_WEEKLY_KEY);
    const hardReset = reset7 || resetF;
    const prevReset7 = reset7 ? anchor!.sample.resets?.[cred.id]?.seven_day : undefined;
    const prevResetF = resetF ? anchor!.sample.resets?.[cred.id]?.[FABLE_WEEKLY_KEY] : undefined;
    const prevResetAt = prevReset7 !== undefined && prevResetF !== undefined
      ? Math.max(prevReset7, prevResetF) : (prevReset7 ?? prevResetF);
    const rolledSynthetic = hardReset && ((prevReset7 !== undefined && rawObs7 !== null && rawObs7 < prevReset7)
      || (prevResetF !== undefined && rawObsF !== null && rawObsF < prevResetF)
      || (rawObsMs !== null && anchor!.obsMs !== null && rawObsMs <= anchor!.obsMs));
    const preAnchorObs = !hardReset && anchor !== null && rawObsMs !== null && rawObsMs < anchor.atMs;
    const staleObs = rolledSynthetic || preAnchorObs
      || (rawObsMs !== null && previous !== null && previous.obsMs !== null && rawObsMs < previous.obsMs);
    const obsMs = staleObs ? null : rawObsMs;
    const syntheticAtMs = rolledSynthetic && prevResetAt !== undefined ? Math.max(prevResetAt, anchor!.atMs) : null;
    const reading: ClaudeWeeklyReading = syntheticAtMs !== null
      ? { ...entry, atMs: syntheticAtMs, day: localDay(syntheticAtMs), obsMs: null, u7, uF }
      : { ...readingAt(entry, obsMs), u7, uF };
    if (!anchor) { anchor = reading; previous = reading; peak7 = u7; peakF = uF; continue; }

    if (!hardReset && previous && obsMs !== null && previous.obsMs !== null && obsMs === previous.obsMs
      && Math.abs(u7 - previous.u7) < MIN_ATOMIC_DELTA_PERCENT && Math.abs(uF - previous.uF) < MIN_ATOMIC_DELTA_PERCENT) continue;

    const prior = previous;
    previous = reading;
    if (hardReset) {
      evidence.push(null);
      flushRun(MIN_INTEGER_INTERVAL_PERCENT);
      anchor = reading; peak7 = u7; peakF = uF; recovering = false;
      continue;
    }
    if (u7 < anchor.u7 || uF < anchor.uF || recovering) {
      evidence.push(null);
      if (peak7 - u7 >= CREDIT_RESET_MIN_DROP_PERCENT || peakF - uF >= CREDIT_RESET_MIN_DROP_PERCENT) {
        flushRun(MIN_INTEGER_INTERVAL_PERCENT);
        anchor = reading; peak7 = u7; peakF = uF; recovering = false;
      } else if (u7 >= peak7 && uF >= peakF) {
        anchor = reading; peak7 = u7; peakF = uF; recovering = false;
      } else {
        flushRun(MIN_INTEGER_INTERVAL_PERCENT);
        recovering = true;
      }
      continue;
    }
    const d7 = u7 - anchor.u7;
    const dF = uF - anchor.uF;
    const advanced = d7 >= MIN_ATOMIC_DELTA_PERCENT || dF >= MIN_ATOMIC_DELTA_PERCENT;
    const fableCapped = anchor.uF < FULL_PERCENT && uF >= FULL_PERCENT;
    if (anchor.day < oldestDay || u7 >= FULL_PERCENT || fableCapped) {
      evidence.push(null);
      if (advanced) {
        flushRun(MIN_INTEGER_INTERVAL_PERCENT);
        anchor = reading; peak7 = u7; peakF = uF;
      }
      continue;
    }
    const spend = advanced ? intervalSpend(events, cred.provider, 'seven_day', anchor.atMs, reading.atMs) : null;
    if (prior) {
      const unreliable = uF >= FULL_PERCENT
        || untrackedResetGap(prior, reading, cred.id, 'seven_day', prior.u7)
        || untrackedResetGap(prior, reading, cred.id, FABLE_WEEKLY_KEY, prior.uF);
      if (unreliable || prior.obsMs === null || reading.obsMs === null || reading.obsMs <= prior.obsMs || reading.obsMs < lastPendingAtMs) {
        evidence.push(null);
      } else {
        const pollSpend = (prior === anchor ? spend : null) ?? intervalSpend(events, cred.provider, 'seven_day', prior.obsMs, reading.obsMs);
        const delta = u7 - prior.u7 - FABLE_WEEKLY_SHARE_OF_SEVEN_DAY * (uF - prior.uF);
        lastPendingAtMs = reading.obsMs;
        evidence.push(pollSpend.unpriced || pollSpend.nonFableUsd < 0 ? null
          : { delta, usd: pollSpend.nonFableUsd, pendingUsd: pendingUsd(reading.obsMs) });
      }
    }
    if (!spend) continue;
    anchor = reading; peak7 = Math.max(peak7, u7); peakF = Math.max(peakF, uF);
    if (spend.unpriced) { flushRun(MIN_INTEGER_INTERVAL_PERCENT); continue; }
    if (d7 > 0 && spend.usd <= 0) { unmatchedIntervals += 1; flushRun(MIN_INTEGER_INTERVAL_PERCENT); continue; }

    runD7 += d7; runDF += dF; runUsd += spend.nonFableUsd;
    if (runD7 - FABLE_WEEKLY_SHARE_OF_SEVEN_DAY * runDF >= MIN_INTEGER_INTERVAL_PERCENT && runUsd > 0) {
      flushRun(MIN_INTEGER_INTERVAL_PERCENT);
    }
  }
  flushRun(MIN_INTEGER_INTERVAL_PERCENT);
  return summarizeIntervals(intervals, unmatchedIntervals, evidence,
    INTEGER_TICK_PERCENT * (1 + FABLE_WEEKLY_SHARE_OF_SEVEN_DAY));
}

/** Merges live `cred.windows` with keys observed in `samples` so expired or not-yet-polled accounts still compute Plan Reach. */
function windowsForCredential(
  cred: QuotaCredentialContext,
  samples: readonly DatedSample[],
): { key: string; durationMs: number | null; scoped: boolean }[] {
  const byKey = new Map(cred.windows.map((w) => [w.key, w]));
  for (const { sample } of samples) {
    const used = sample.used[cred.id];
    if (!used) continue;
    for (const key of Object.keys(used)) {
      if (byKey.has(key)) continue;
      const unscoped = key === 'five_hour' || key === 'seven_day' || key === 'primary' || key === 'secondary';
      byKey.set(key, { key, durationMs: null, scoped: !unscoped });
    }
  }
  return [...byKey.values()];
}

/** Computes implied API dollar values ($/100%) for every observed 5-hour and weekly credential window. */
export function estimateQuotaWindows(db: Db, context: QuotaContext): QuotaWindowSummary[] {
  if (!context.samples.length || !context.credentials.length) return [];
  const oldestDay = oldestRetainedDay(db);
  if (oldestDay === null) return [];

  const sortedSamples: DatedSample[] = context.samples
    .map((sample) => { const atMs = Date.parse(sample.at); return { atMs, day: Number.isFinite(atMs) ? localDay(atMs) : '', sample }; })
    .filter((s) => Number.isFinite(s.atMs))
    .sort((a, b) => a.atMs - b.atMs);
  if (sortedSamples.length < 2) return [];

  let fromMs = sortedSamples[0]!.atMs, toMs = sortedSamples.at(-1)!.atMs;
  for (const { sample } of sortedSamples) {
    if (!sample.observed) continue;
    for (const windows of Object.values(sample.observed)) {
      for (const obs of Object.values(windows)) {
        if (!Number.isFinite(obs)) continue;
        if (obs < fromMs) fromMs = obs;
        if (obs > toMs) toMs = obs;
      }
    }
  }
  if (fromMs >= toMs) return [];

  const authIndices = new Set(context.credentials.map((c) => c.authIndex));
  const spendByAuth = loadSpendByAuth(db, fromMs, toMs, authIndices);
  const results: QuotaWindowSummary[] = [];

  for (const cred of context.credentials) {
    const events = spendByAuth.get(cred.authIndex);
    if (!events?.length) continue;
    const windows = windowsForCredential(cred, sortedSamples);
    const hasFableWindow = cred.provider === 'claude' && windows.some((w) => w.key === FABLE_WEEKLY_KEY);
    const push = (windowKey: string, bucket: 'fiveHour' | 'weekly', scoped: boolean, estimate: QuotaWindowEstimate | null) => {
      if (estimate) results.push({ credentialId: cred.id, authIndex: cred.authIndex, provider: cred.provider, planLabel: cred.planLabel, windowKey, bucket, scoped, estimate });
    };
    for (const w of windows) {
      const bucket = windowBucket(cred.provider, w);
      if (!bucket) continue;
      if (cred.provider === 'claude' && w.key === 'seven_day' && hasFableWindow) {
        const isolated = estimateClaudeSevenDayNonFable(sortedSamples, cred, events, oldestDay);
        push(w.key, bucket, w.scoped, isolated ?? estimateWindow(sortedSamples, cred, w.key, events, oldestDay));
        continue;
      }
      if (cred.provider === 'claude' && w.key === 'five_hour' && hasFableWindow) {
        const nonFable = estimateWindow(sortedSamples, cred, w.key, events, oldestDay, 'non-fable-only');
        push(w.key, bucket, w.scoped, nonFable ?? estimateWindow(sortedSamples, cred, w.key, events, oldestDay));
        const fableOnly = estimateWindow(sortedSamples, cred, w.key, events, oldestDay, 'fable-only');
        push(FABLE_FIVE_HOUR_KEY, 'fiveHour', true, fableOnly);
        continue;
      }
      push(w.key, bucket, w.scoped, estimateWindow(sortedSamples, cred, w.key, events, oldestDay));
    }
  }
  return results;
}
