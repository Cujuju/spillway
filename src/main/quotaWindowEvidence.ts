import { quantile } from '@shared/activityCompare';
import type { QuotaWindowEstimate } from '@shared/quotaValue';

const PERCENT_SCALE = 100;
/** Minimum total observed percent required before publishing a bucket estimate. */
const MIN_OBSERVED_PERCENT = 1;
const RATE_BOUND_RELATIVE_TOLERANCE = 1e-6;
const Q25 = 0.25;
const Q50 = 0.5;
const Q75 = 0.75;

export interface CleanInterval { delta: number; usd: number }
/** Null separates polls that cannot be compared across a reset or incomplete attribution. */
export type QuotaEvidence = (CleanInterval & { pendingUsd: number }) | null;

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

export function summarizeIntervals(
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
