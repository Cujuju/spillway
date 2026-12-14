import { FABLE_WEEKLY_SHARE_OF_SEVEN_DAY, type QuotaWindowEstimate } from '@shared/quotaValue';
import type { HistorySample } from '@shared/types';
import { resetBetween } from '@shared/usageWindows';
import { intervalSpend, matchedSpend, pendingSpend, windowSpend, type AccountSpend, type SpendFilter } from './quotaSpend';
import type { QuotaCredentialContext } from './quotaValue';
import { summarizeIntervals, type CleanInterval, type QuotaEvidence } from './quotaWindowEvidence';

/** Cap saturation: crossing into 100% can clamp true consumption and overstate $/100%. */
const FULL_PERCENT = 100;
/** Ignores sub-0.01% floating-point noise in repeated fractional quota readings. */
const MIN_ATOMIC_DELTA_PERCENT = 0.01;
/** Smallest fractional interval kept for median/IQR (Antigravity reports fractional percent). */
const MIN_FRACTIONAL_INTERVAL_PERCENT = 0.5;
/** Coalesces 1% integer ticks (Claude, Codex) so endpoint rounding stays bounded. */
const MIN_INTEGER_INTERVAL_PERCENT = 2;
/** Without reset timestamps (legacy samples), gaps wider than 2 hours may conceal a reset. */
const MAX_UNTRACKED_RESET_GAP_MS = 2 * 3_600_000;
/** Drops this large with the same reset timestamp are mid-window reset credits (e.g. Fable 100%→0%, 7d 100%→50%); smaller dips are transient poll jitter. */
const CREDIT_RESET_MIN_DROP_PERCENT = 20;
/** One-point quota ticks bound the error in a difference of two readings. */
const INTEGER_TICK_PERCENT = 1;
export const FABLE_WEEKLY_KEY = 'seven_day_fable';

export interface DatedSample { atMs: number; sample: HistorySample }
/** Plans values only spend matched to quota. Forecasting can additionally infer the effect of shared usage. */
export type EstimateBasis = 'matched' | 'adjusted';
type QuotaReading = DatedSample & { used: number; obsMs: number | null };
type ClaudeWeeklyReading = DatedSample & { u7: number; uF: number; obsMs: number | null };

function untrackedResetGap(from: DatedSample, to: DatedSample, id: string, key: string, used: number): boolean {
  return used > 0 && from.sample.resets?.[id]?.[key] === undefined && to.atMs - from.atMs > MAX_UNTRACKED_RESET_GAP_MS;
}

function observedAtMs(sample: HistorySample, credId: string, windowKey: string): number | null {
  const obs = sample.observed?.[credId]?.[windowKey];
  return typeof obs === 'number' && Number.isFinite(obs) ? obs : null;
}

function readingAt(entry: DatedSample, obsMs: number | null): DatedSample & { obsMs: number | null } {
  return obsMs !== null ? { ...entry, atMs: obsMs, obsMs } : { ...entry, obsMs: null };
}

/** Estimates one credential window's $/100% from clean, no-reset transitions, ignoring transient poll dips. */
export function estimateWindow(
  samples: readonly DatedSample[],
  cred: QuotaCredentialContext,
  windowKey: string,
  account: AccountSpend,
  spendFilter: SpendFilter = 'all',
  basis: EstimateBasis = 'adjusted',
): QuotaWindowEstimate | null {
  const integerTicks = cred.provider === 'claude' || cred.provider === 'codex';
  const tickPercent = integerTicks ? INTEGER_TICK_PERCENT : MIN_FRACTIONAL_INTERVAL_PERCENT;
  const win = windowSpend(account, cred.provider, windowKey);
  const pendingUsd = basis === 'adjusted' ? pendingSpend(win, spendFilter) : null;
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
    const rolledSynthetic = hardReset && prevResetAt !== undefined && prevResetAt <= entry.atMs && rawObsMs !== null
      && (rawObsMs < prevResetAt || (anchor!.obsMs !== null && rawObsMs <= anchor!.obsMs));
    const preAnchorObs = (basis === 'matched' || !hardReset) && anchor !== null && rawObsMs !== null && rawObsMs < anchor.atMs;
    const staleObs = rolledSynthetic || preAnchorObs
      || (rawObsMs !== null && previous !== null && previous.obsMs !== null && rawObsMs < previous.obsMs);
    if (basis === 'matched' && staleObs && !rolledSynthetic) continue;
    const obsMs = staleObs ? null : rawObsMs;
    const syntheticAtMs = rolledSynthetic ? Math.max(prevResetAt, anchor!.atMs) : null;
    const reading: QuotaReading = syntheticAtMs !== null
      ? { ...entry, atMs: syntheticAtMs, obsMs: null, used }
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
    if (anchor.atMs < account.fromMs || used >= FULL_PERCENT) {
      evidence.push(null);
      if (advanced) {
        flushRun(MIN_FRACTIONAL_INTERVAL_PERCENT);
        anchor = reading; peakUsed = used;
      }
      continue;
    }
    const spend = advanced ? intervalSpend(win, anchor.atMs, reading.atMs) : null;
    if (prior && pendingUsd) {
      // Only assert the sharing lower bound when both endpoints carry distinct provider observation timestamps.
      if (prior.obsMs !== null && reading.obsMs !== null && reading.obsMs > prior.obsMs && reading.obsMs >= lastPendingAtMs) {
        const pollDelta = used - prior.used;
        const pollSpend = (prior === anchor ? spend : null) ?? intervalSpend(win, prior.obsMs, reading.obsMs);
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
export function estimateClaudeSevenDayNonFable(
  samples: readonly DatedSample[],
  cred: QuotaCredentialContext,
  account: AccountSpend,
  basis: EstimateBasis = 'adjusted',
): QuotaWindowEstimate | null {
  const evidence: QuotaEvidence[] = [];
  const win = windowSpend(account, cred.provider, 'seven_day');
  const pendingUsd = basis === 'adjusted' ? pendingSpend(win, 'non-fable-only') : null;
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
    const rolledSynthetic = hardReset && prevResetAt !== undefined && prevResetAt <= entry.atMs
      && ((prevReset7 !== undefined && rawObs7 !== null && rawObs7 < prevReset7)
      || (prevResetF !== undefined && rawObsF !== null && rawObsF < prevResetF)
      || (rawObsMs !== null && anchor!.obsMs !== null && rawObsMs <= anchor!.obsMs));
    // Different provider times cannot measure a coupled delta. Reuse the general window if no paired history remains.
    if (basis === 'matched' && !rolledSynthetic && rawObs7 !== rawObsF) continue;
    const preAnchorObs = (basis === 'matched' || !hardReset) && anchor !== null && rawObsMs !== null && rawObsMs < anchor.atMs;
    const staleObs = rolledSynthetic || preAnchorObs
      || (rawObsMs !== null && previous !== null && previous.obsMs !== null && rawObsMs < previous.obsMs);
    if (basis === 'matched' && staleObs && !rolledSynthetic) continue;
    const obsMs = staleObs ? null : rawObsMs;
    const syntheticAtMs = rolledSynthetic ? Math.max(prevResetAt, anchor!.atMs) : null;
    const reading: ClaudeWeeklyReading = syntheticAtMs !== null
      ? { ...entry, atMs: syntheticAtMs, obsMs: null, u7, uF }
      : { ...readingAt(entry, obsMs), u7, uF };
    if (!anchor) { anchor = reading; previous = reading; peak7 = u7; peakF = uF; continue; }

    if (!hardReset && previous && obsMs !== null && previous.obsMs !== null && obsMs === previous.obsMs
      && Math.abs(u7 - previous.u7) < MIN_ATOMIC_DELTA_PERCENT && Math.abs(uF - previous.uF) < MIN_ATOMIC_DELTA_PERCENT) continue;

    const prior = previous;
    previous = reading;
    if (hardReset || (basis === 'matched' && (untrackedResetGap(anchor, reading, cred.id, 'seven_day', anchor.u7)
      || untrackedResetGap(anchor, reading, cred.id, FABLE_WEEKLY_KEY, anchor.uF)))) {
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
    if (anchor.atMs < account.fromMs || u7 >= FULL_PERCENT || fableCapped) {
      evidence.push(null);
      if (advanced) {
        flushRun(MIN_INTEGER_INTERVAL_PERCENT);
        anchor = reading; peak7 = u7; peakF = uF;
      }
      continue;
    }
    const spend = advanced ? intervalSpend(win, anchor.atMs, reading.atMs) : null;
    if (prior && pendingUsd) {
      const unreliable = uF >= FULL_PERCENT
        || untrackedResetGap(prior, reading, cred.id, 'seven_day', prior.u7)
        || untrackedResetGap(prior, reading, cred.id, FABLE_WEEKLY_KEY, prior.uF);
      if (unreliable || prior.obsMs === null || reading.obsMs === null || reading.obsMs <= prior.obsMs || reading.obsMs < lastPendingAtMs) {
        evidence.push(null);
      } else {
        const pollSpend = (prior === anchor ? spend : null) ?? intervalSpend(win, prior.obsMs, reading.obsMs);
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
