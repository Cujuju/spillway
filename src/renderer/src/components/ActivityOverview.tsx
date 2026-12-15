import '../styles/compare.css';
import { createMemo, Show, type JSX } from 'solid-js';
import { STREAM_SPEED_HELP } from '@shared/decodeSpeed';
import { pooledSpeed } from '../lib/streamSpeed';
import { speedSamplesText } from './SpeedValue';
import { inScope, type ActivityScope } from '@shared/activityScope';
import type { CompareReport } from '@shared/activityCompare';
import {
  axisLabel, bucketStarts, bucketTitle, bucketUnit, type BucketUnit, type Span,
} from '../lib/activityRange';
import { byAccount, byClient, byModel, byModelEffort, series, summarize } from '../lib/activityStats';
import { compactNumber, tokPerSec, usd } from '../lib/format';
import type { ActivityBucket } from '@shared/types';
import { now, settings } from '../store';
import { ActivityBoard, type PendingChart } from './ActivityBoard';
import { ActivityInfo } from './ActivityInfo';
import { costText, countRows, hitRate, savings } from './activityFormat';
import type { ActivityData, TrendSeries } from './activityPanels';
import { appLocale } from '@shared/timeFormat';

function Stat(props: { label: string; value: string; sub: string; title?: string; info?: JSX.Element }) {
  return (
    <div class="stat-cell" title={props.title}>
      <div class="stat-label">{props.label}<Show when={props.info}> {props.info}</Show></div>
      <div class="stat-value">{props.value}</div>
      <div class="stat-sub truncate">{props.sub}</div>
    </div>
  );
}

/** Totals for `scope` over the page's time frame (`span`) on top; the charts below are tiles the user arranges. `placing` comes from the page's add menus. */
export function ActivityOverview(props: {
  buckets: ActivityBucket[]; scope: ActivityScope; account: (authIndex: string | null) => string;
  span: Span; compare: CompareReport | null | undefined; placing: PendingChart | null; onPlacingEnd: () => void;
}) {
  const span = () => props.span;
  const unit = createMemo(() => bucketUnit(span()));
  const rows = createMemo(() => props.buckets.filter(r => inScope(props.scope, r)));
  const scoped = createMemo(() => rows().filter((r) => r.start >= span().from && r.start <= span().to));
  const total = createMemo(() => summarize(scoped()));
  const trendSeries = (u: () => BucketUnit): TrendSeries => {
    const points = createMemo(() => series(scoped(), bucketStarts(span(), u()), span().to));
    const pointTitle = (i: number) => bucketTitle(points()[i]!.start, points()[i]!.end, u());
    return {
      points,
      xLabel: (t) => axisLabel(t, u()),
      pointTitle,
      tip: (i) => ({ title: pointTitle(i), rows: countRows(points()[i]!.summary) }),
    };
  };
  const models = createMemo(() => byModel(scoped()));
  const efforts = createMemo(() => byModelEffort(scoped()));
  const accountRows = createMemo(() => byAccount(scoped()));
  const clientRows = createMemo(() => byClient(scoped()));
  const unpriced = createMemo(() => models().filter((m) => m.summary.unpricedRequests > 0).map((m) => m.model));
  const data: ActivityData = {
    unit,
    series: trendSeries,
    rows,
    span,
    now,
    models,
    efforts,
    accounts: accountRows,
    clients: clientRows,
    account: (authIndex) => props.account(authIndex),
    total,
    compare: () => props.compare,
    retentionDays: () => settings().activity.retentionDays,
  };

  return (
    <>
      <div class="card stat-strip">
        <Stat label="API cost" value={costText(total())} sub="at list prices" info={<ActivityInfo unpriced={unpriced()} />} />
        <Stat label="Tokens" value={compactNumber(total().totalTokens)} sub={`${compactNumber(total().outputTokens)} output`} />
        <Stat label="Requests" value={total().requests.toLocaleString(appLocale())} sub={`${total().failed.toLocaleString(appLocale())} failed`} />
        <Stat label={pooledSpeed(total()).basis === 'estimated' ? 'Est. stream speed' : 'Stream speed'} value={tokPerSec(pooledSpeed(total()).value)}
          sub={speedSamplesText(pooledSpeed(total()))}
          title={STREAM_SPEED_HELP} />
        <Stat label="Cache hit" value={hitRate(total())} sub={`${compactNumber(total().cachedTokens)} from cache`} title="Prompt tokens served from the prompt cache" />
        <Stat label="Cache savings" value={usd(savings(total()))} sub="vs. no caching" title="List-price cost with every prompt token uncached, minus the estimate" />
      </div>

      <ActivityBoard data={data} placing={props.placing} onPlacingEnd={props.onPlacingEnd} />
    </>
  );
}
