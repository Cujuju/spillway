import type { ActivityMetric } from '@shared/activityBoard';
import { addCounts, emptyCounts } from '@shared/activityCounts';
import { accountKey, clientKey } from '@shared/activityScope';
import { promptTokens, uncachedInputTokens } from '@shared/modelPrices';
import type { ActivityBucket, ActivityCounts } from '@shared/types';
import { dateTimeFormat, formatDate } from '@shared/timeFormat';
import { bucketStarts, type BucketUnit, type Span } from './activityRange';

export type Metric = ActivityMetric;

/** Raw `inputTokens` is left out: providers report it with or without cache reads (#420). */
export interface Summary extends Omit<ActivityCounts, 'inputTokens'> {
  /** Prompt tokens not read from or written to cache; with cache reads and billed cache writes, they make up `promptTokens`. */
  uncachedInputTokens: number;
  /** Tokens the model read, cached or not. */
  promptTokens: number;
  /** Prompt plus output tokens. */
  totalTokens: number;
  /** Share of prompt tokens served from cache; null with no prompt tokens. */
  cacheHitRate: number | null;
}

export function summarize(rows: readonly (ActivityCounts & { provider: string })[]): Summary {
  const sum = emptyCounts();
  let uncached = 0;
  let prompt = 0;
  for (const r of rows) {
    addCounts(sum, r);
    uncached += uncachedInputTokens(r.provider, r);
    prompt += promptTokens(r.provider, r);
  }
  const { inputTokens: _raw, ...c } = sum;
  return { ...c, uncachedInputTokens: uncached, promptTokens: prompt, totalTokens: prompt + c.outputTokens, cacheHitRate: prompt > 0 ? c.cachedTokens / prompt : null };
}

/** Column label for `uncachedInputTokens`, the one meaning Input has across providers. */
export const UNCACHED_INPUT_LABEL = 'Uncached input';

export const metricValue = (s: Summary, m: Metric) => (m === 'cost' ? s.costUsd : m === 'tokens' ? s.totalTokens : s.requests);

export interface SeriesPoint {
  start: number;
  end: number;
  summary: Summary;
}

/** Last bucket starting at or before the timestamp, or -1 before the series. */
export function seriesIndex(starts: readonly number[], at: number): number {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (starts[mid]! <= at) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

/** Sums rows into the range's buckets; rows before the first bucket are left out. */
export function series(rows: ActivityBucket[], starts: number[], now: number): SeriesPoint[] {
  if (!starts.length) return [];
  const groups = starts.map(() => [] as ActivityBucket[]);
  for (const r of rows) {
    if (r.start < starts[0]! || r.start > now) continue;
    groups[seriesIndex(starts, r.start)]!.push(r);
  }
  return starts.map((start, i) => ({ start, end: starts[i + 1] ?? now, summary: summarize(groups[i]!) }));
}

/** Charts at the same resolution share one grouping for this set of scoped buckets and time range. */
export function seriesByUnit(rows: ActivityBucket[], range: Span) {
  const grouped = new Map<BucketUnit, SeriesPoint[]>();
  return (unit: BucketUnit) => {
    let points = grouped.get(unit);
    if (!points) {
      points = series(rows, bucketStarts(range, unit), range.to);
      grouped.set(unit, points);
    }
    return points;
  };
}

export interface ModelRow {
  provider: string;
  model: string;
  summary: Summary;
}

export interface AccountRow {
  provider: string;
  authIndex: string | null;
  summary: Summary;
}

/** Sums rows sharing a key, costliest first, then by tokens; `first` is any row of the group. */
function groupSummaries(rows: ActivityBucket[], keyOf: (r: ActivityBucket) => string): { first: ActivityBucket; summary: Summary }[] {
  const groups = new Map<string, ActivityBucket[]>();
  for (const r of rows) {
    const key = keyOf(r);
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }
  return [...groups.values()]
    .map((g) => ({ first: g[0]!, summary: summarize(g) }))
    .sort((a, b) => b.summary.costUsd - a.summary.costUsd || b.summary.totalTokens - a.summary.totalTokens);
}

/** Per provider and model, costliest first, then by tokens. */
export const byModel = (rows: ActivityBucket[]): ModelRow[] =>
  groupSummaries(rows, (r) => `${r.provider}|${r.model}`).map(({ first, summary }) => ({ provider: first.provider, model: first.model, summary }));

/** One effective model at one reasoning effort; `effectiveKnown` is false when only the requested model was logged. */
export interface ModelEffortRow {
  provider: string;
  model: string;
  effectiveKnown: boolean;
  effort: string | null;
  summary: Summary;
}

/** Unknown effective models remain distinct from observed ones, even if the requested name matches. */
export const byModelEffort = (rows: ActivityBucket[]): ModelEffortRow[] =>
  groupSummaries(rows, (r) => JSON.stringify([r.provider, r.effectiveModel ?? null, r.effectiveModel ? null : r.model, r.reasoningEffort ?? null]))
    .map(({ first, summary }) => ({ provider: first.provider, model: first.effectiveModel ?? first.model,
      effectiveKnown: !!first.effectiveModel, effort: first.reasoningEffort ?? null, summary }));

export const timingMean = (sum: number, count: number): number | null => count > 0 ? sum / count : null;

/** One client's totals in the range. */
export interface ClientRow {
  client: string | null;
  summary: Summary;
}

/** Per client, costliest first, then by tokens. */
export const byClient = (rows: ActivityBucket[]): ClientRow[] =>
  groupSummaries(rows, (r) => clientKey(r.client)).map(({ first, summary }) => ({ client: first.client, summary }));

/** Per account, costliest first, then by tokens. An authIndex belongs to one provider. */
export const byAccount = (rows: ActivityBucket[]): AccountRow[] =>
  groupSummaries(rows, (r) => accountKey(r.authIndex)).map(({ first, summary }) => ({ provider: first.provider, authIndex: first.authIndex, summary }));

/** Hour of day, local clock, for chart and grid labels. */
export const hourLabel = (h: number) => formatDate(dateTimeFormat({ hour: 'numeric' }), new Date(2000, 0, 1, h));
