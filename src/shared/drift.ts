import type { DecodeCounts } from './activityCounts';
import type { ActivityScope } from './activityScope';
import { pooledTokPerSec } from './decodeSpeed';
export interface DriftQuery { from: string; to: string; scope: ActivityScope }
/** `observedAttempts`: attempts from sources that see failures (the proxy); the failure-rate denominator. */
export interface DriftDay extends DecodeCounts { day: string; replies: number; failed: number; observedAttempts: number; outputTokens: number; thinkingTokens: number; thinkingKnown: number; noThinking: number; ttftSumMs: number; ttftCount: number; latencySumMs: number; latencyCount: number }
export interface DriftChange { at: string; day: string; kind: 'client-version' | 'settings'; client: string | null; from: string | null; to: string; details: string[] }
export interface DriftSeries { key: string; provider: string; model: string; effort: string | null; replies: number; days: DriftDay[]; changes: DriftChange[] }
export interface DriftReport { from: string; to: string; retainedFrom: string | null; series: DriftSeries[] }
/** Three weeks cover weekday variation and stabilize the median spread. */
export const DRIFT_BASELINE_DAYS = 21;
/** Five days avoid baselines built on isolated samples. */
export const DRIFT_MIN_BASELINE_DAYS = 5;
/** Thirty observations suppress small daily samples. */
export const DRIFT_MIN_DAY_SAMPLES = 30;
/** Iglewicz–Hoaglin modified z-score outlier cutoff. */
export const DRIFT_FLAG_Z = 3.5;
/** A five percent floor stabilizes constant baselines. */
export const DRIFT_MIN_SPREAD_FRACTION = 0.05;
/** Normal-consistent scale for median absolute deviation. */
const MAD_SCALE = 1.4826;
// For independent Gaussian z-scores, the reference targets a one-sigma shift and the limit gives an in-control run length near 465.
const CUSUM_REFERENCE = 0.5;
const CUSUM_LIMIT = 5;
export const DRIFT_METRICS = ['thinkingPerReply', 'outputPerReply', 'noThinkingRate', 'meanTtftMs', 'measuredTokPerSec', 'decodeTokPerSec', 'failureRate'] as const;
export type DriftMetric = typeof DRIFT_METRICS[number];
// Three tok/s suppress negligible day-to-day throughput wobble.
const DRIFT_MIN_SPEED_SPREAD = 3;
export const DRIFT_MIN_SPREAD: Record<DriftMetric, number> = {
  // Ten tokens suppress negligible changes in thinking output.
  thinkingPerReply: 10,
  // Ten tokens suppress negligible changes in reply length.
  outputPerReply: 10,
  // One percentage point keeps one no-thinking reply in thirty below the cutoff.
  noThinkingRate: 0.01,
  // One percentage point keeps one failure in thirty below the cutoff.
  failureRate: 0.01,
  // Fifty milliseconds suppress small timing fluctuations.
  meanTtftMs: 50,
  measuredTokPerSec: DRIFT_MIN_SPEED_SPREAD,
  decodeTokPerSec: DRIFT_MIN_SPEED_SPREAD,
};
interface DriftSample { value: number; sum: number; count: number }
function driftSample(day: DriftDay, metric: DriftMetric): DriftSample | null {
  if (metric === 'decodeTokPerSec' || metric === 'measuredTokPerSec') {
    const [tokens, ms, count] = metric === 'measuredTokPerSec'
      ? [day.measuredDecodeTokens, day.measuredDecodeMs, day.measuredDecodeCount]
      : [day.decodeTokens, day.decodeMs, day.decodeCount];
    if (count < DRIFT_MIN_DAY_SAMPLES) return null;
    const value = pooledTokPerSec(tokens, ms, count);
    return value === null ? null : { value, sum: tokens, count };
  }
  const [sum, count] = metric === 'thinkingPerReply' ? [day.thinkingTokens, day.thinkingKnown] : metric === 'outputPerReply' ? [day.outputTokens, day.replies] : metric === 'noThinkingRate' ? [day.noThinking, day.thinkingKnown] : metric === 'meanTtftMs' ? [day.ttftSumMs, day.ttftCount] : [day.failed, day.observedAttempts];
  return count < DRIFT_MIN_DAY_SAMPLES ? null : { value: sum / count, sum, count };
}
export function driftValue(day: DriftDay, metric: DriftMetric): number | null {
  return driftSample(day, metric)?.value ?? null;
}
export interface DriftPoint { day: string; value: number | null; baseline: number | null; low: number | null; high: number | null; z: number | null; flagged: 'up' | 'down' | null }
const median = (values: number[]) => { const s = [...values].sort((a, b) => a - b), m = Math.floor(s.length / 2); return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
export function driftPoints(days: DriftDay[], metric: DriftMetric): DriftPoint[] {
  const history: DriftSample[] = [];
  const isRate = metric === 'noThinkingRate' || metric === 'failureRate';
  let up = 0;
  let down = 0;
  return days.map((d) => {
    const sample = driftSample(d, metric);
    const value = sample?.value ?? null;
    const priorSamples = history.slice(-DRIFT_BASELINE_DAYS);
    const previous = priorSamples.map((past) => past.value);
    const baseline = previous.length >= DRIFT_MIN_BASELINE_DAYS ? median(previous) : null;
    let rate: number | null = null;
    let samplingSpread = 0;
    if (sample && baseline !== null && isRate) {
      // Pool historical events so rare events contribute even when the daily median is zero.
      let events = 0;
      let count = 0;
      for (const past of priorSamples) {
        events += past.sum;
        count += past.count;
      }
      rate = events / count;
      samplingSpread = Math.sqrt(Math.max(0, rate * (1 - rate)) / sample.count);
    }
    const spread = baseline === null ? null : Math.max(
      MAD_SCALE * median(previous.map((v) => Math.abs(v - baseline))),
      Math.abs(baseline) * DRIFT_MIN_SPREAD_FRACTION,
      DRIFT_MIN_SPREAD[metric],
      samplingSpread,
    );
    const z = value !== null && baseline !== null && spread ? (value - baseline) / spread : null;
    // Use the pooled rate only when the daily median is zero so rare events do not drift upward without biasing non-zero medians.
    const cusumCenter = isRate && baseline === 0 && rate !== null ? rate : baseline;
    const cusumZ = value !== null && cusumCenter !== null && spread ? (value - cusumCenter) / spread : null;
    let flagged: DriftPoint['flagged'] = null;
    if (z !== null && cusumZ !== null) {
      up = Math.max(0, up + cusumZ - CUSUM_REFERENCE);
      down = Math.max(0, down - cusumZ - CUSUM_REFERENCE);
      if (z >= DRIFT_FLAG_Z || up >= CUSUM_LIMIT) flagged = 'up';
      else if (z <= -DRIFT_FLAG_Z || down >= CUSUM_LIMIT) flagged = 'down';
      if (flagged) {
        up = 0;
        down = 0;
      }
    }
    if (sample) history.push(sample);
    return { day: d.day, value, baseline, low: baseline !== null && spread !== null ? baseline - DRIFT_FLAG_Z * spread : null, high: baseline !== null && spread !== null ? baseline + DRIFT_FLAG_Z * spread : null, z, flagged };
  });
}
