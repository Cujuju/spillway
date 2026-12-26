import { inScope, type ActivityScope } from '@shared/activityScope';
import { promptTokens } from '@shared/modelPrices';
import type { WasteReport } from '@shared/activityWaste';
import type { DriftReport } from '@shared/drift';
import type { EvalCaseSummary } from '@shared/evalCase';
import type { PlanValueReport } from '@shared/planValue';
import type { TracePage } from '@shared/sessionTrace';
import type { ThinkingReport } from '@shared/thinking';
import type { ActivityBucket } from '@shared/types';
import { bucketStarts, bucketUnit, type Span } from './activityRange';
import { seriesIndex } from './activityStats';
import { shownSeries, summarizeSeries, verdict } from './driftView';
import { compactNumber, exactCount, usd } from './format';
import { trendLine } from './trendLine';

/** The headline an Activity tab shows under its name. */
export interface Figure {
  text: string;
  /** The figure in words, for the tab's hover title. */
  title: string;
  /** Needs a look: shown with a dot as well as a colour. */
  warn?: boolean;
  /** Trend path over the time frame (trendLine). */
  line?: string;
}

const NONE = '—';
const PERCENT = 100;
const COMPACT_DOLLARS_FROM = 1_000;
const WHOLE_DOLLARS_FROM = 100;
/** Every bill has some cold misses; past this share of spend they are worth a look. */
export const WASTE_WARN_SHARE = 0.05;

const count = (n: number, one: string, many = `${one}s`) => `${exactCount(n)} ${n === 1 ? one : many}`;
const percent = (share: number, digits = 0) => `${(share * PERCENT).toFixed(digits)}%`;
/** Short enough for a tab: "$38.3K", "$412", "$4.12". */
export const tabUsd = (v: number): string =>
  v >= COMPACT_DOLLARS_FROM ? `$${compactNumber(v)}` : usd(v, v >= WHOLE_DOLLARS_FROM ? 0 : undefined);

const emptyFigureCounts = () => ({ requests: 0, costUsd: 0, unpricedRequests: 0, totalTokens: 0 });
type FigureCounts = ReturnType<typeof emptyFigureCounts>;

function addFigureCounts(target: FigureCounts, row: ActivityBucket, tokens: number): void {
  target.requests += row.requests ?? 0;
  target.costUsd += row.costUsd ?? 0;
  target.unpricedRequests += row.unpricedRequests ?? 0;
  target.totalTokens += tokens;
}

/** The tab strip stays live in every view. Aggregate only its displayed metrics, preserving the original cost summation order. */
export function bucketFigures(buckets: ActivityBucket[], scope: ActivityScope, span: Span): Record<'overview' | 'totals' | 'requests', Figure> {
  const starts = bucketStarts(span, bucketUnit(span));
  const points = starts.map(emptyFigureCounts);
  const total = emptyFigureCounts();
  for (const row of buckets) {
    if (!(row.start >= span.from && row.start <= span.to) || !inScope(scope, row)) continue;
    const tokens = promptTokens(row.provider, row) + (row.outputTokens ?? 0);
    addFigureCounts(total, row, tokens);
    addFigureCounts(points[seriesIndex(starts, row.start)]!, row, tokens);
  }
  const line = (read: (s: FigureCounts) => number | null) => trendLine(points.map((s) => (s.requests ? read(s) : null)));
  const unpriced = total.requests > 0 && total.unpricedRequests === total.requests;
  return {
    overview: {
      text: unpriced ? NONE : tabUsd(total.costUsd),
      title: unpriced ? 'No price for these models' : `${usd(total.costUsd)} API cost`,
      line: line((s) => (s.unpricedRequests === s.requests ? null : s.costUsd)),
    },
    totals: { text: compactNumber(total.totalTokens), title: `${exactCount(total.totalTokens)} tokens`, line: line((s) => s.totalTokens) },
    requests: { text: compactNumber(total.requests), title: count(total.requests, 'request'), line: line((s) => s.requests) },
  };
}

export function plansFigure(report: PlanValueReport): Figure {
  const valued = report.groups.flatMap((g) => g.rows).flatMap((r) => (r.valueMultiple === null ? [] : [r.valueMultiple]));
  if (!valued.length) return { text: NONE, title: 'No plan has both a price and a usage estimate yet' };
  const worth = valued.filter((v) => v >= 1).length;
  return { text: `${worth} of ${valued.length}`, title: `${worth} of ${count(valued.length, 'plan')} worth more than the price` };
}

export function wasteFigure(report: WasteReport | null): Figure {
  if (!report?.requests) return { text: NONE, title: 'No stored requests' };
  const cold = report.coldMisses.total.costUsd;
  const share = report.totalCostUsd > 0 ? cold / report.totalCostUsd : 0;
  return { text: tabUsd(cold), title: `${usd(cold)} on cold cache misses, ${percent(share, 1)} of spend`, warn: share >= WASTE_WARN_SHARE };
}

export function tracesFigure(page: Pick<TracePage, 'total' | 'coverage'>): Figure {
  const { limited, limit } = page.coverage;
  return {
    text: `${exactCount(page.total)}${limited ? '+' : ''}`,
    title: `${count(page.total, 'session')} traced${limited ? ` in the newest ${exactCount(limit)} requests` : ''}`,
  };
}

export function driftFigure(report: DriftReport): Figure {
  const tones = shownSeries(report).map((s) => verdict(s, summarizeSeries(s)).tone);
  const flagged = tones.filter((t) => t === 'unusual').length;
  if (flagged) return { text: count(flagged, 'flag'), title: `${count(flagged, 'model and effort', 'models and efforts')} outside the normal range`, warn: true };
  if (tones.includes('steady')) return { text: 'Steady', title: 'Every model is within its normal range' };
  return { text: NONE, title: 'Not enough history to judge drift yet' };
}

export function thinkingFigure(report: ThinkingReport | null): Figure {
  const cost = report?.settings.reduce((n, s) => n + s.costUsd, 0) ?? 0;
  if (!report || cost <= 0) return { text: NONE, title: 'No turns yet' };
  const share = percent(report.settings.reduce((n, s) => n + s.thinkingCostUsd, 0) / cost);
  return { text: share, title: `${share} of turn cost was thinking` };
}

export function evalsFigure(cases: readonly EvalCaseSummary[]): Figure {
  const results = cases.flatMap((c) => (c.replay && c.replay.comparison !== 'not-evaluated' ? [c.replay.comparison] : []));
  if (results.length) {
    const passed = results.filter((r) => r === 'pass').length;
    return { text: `${passed} of ${results.length}`, title: `${passed} of ${count(results.length, 'replayed case')} passed` };
  }
  if (cases.length) return { text: exactCount(cases.length), title: `${count(cases.length, 'case')}, none replayed yet` };
  return { text: NONE, title: 'No eval cases yet' };
}
