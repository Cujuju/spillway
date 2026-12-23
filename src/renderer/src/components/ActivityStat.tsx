import { createMemo, Show, type JSX } from 'solid-js';
import type { Summary } from '../lib/activityStats';
import { pooledSpeed } from '../lib/streamSpeed';
import { savings } from './activityFormat';
import { trendLine } from '../lib/trendLine';

const readings = {
  cost: (s: Summary) => s.unpricedRequests ? null : s.costUsd,
  tokens: (s: Summary) => s.totalTokens,
  requests: (s: Summary) => s.requests,
  speed: (s: Summary) => pooledSpeed(s).value,
  hit: (s: Summary) => s.cacheHitRate,
  savings: (s: Summary) => s.unpricedRequests ? null : savings(s),
};

type Trend = { history: Summary[]; metric: keyof typeof readings } | { history?: never; metric?: never };

export function ActivityStat(props: Trend & {
  label: string; value: string; sub: string; title?: string; info?: JSX.Element;
}) {
  const line = createMemo(() => {
    if (!props.metric || !props.history) return '';
    const read = readings[props.metric];
    return trendLine(props.history.map((s) => s.requests ? read(s) : null));
  });
  return (
    <div class="card card-wash activity-stat" title={props.title}>
      <div class="stat-label">{props.label}<Show when={props.info}> {props.info}</Show></div>
      <div class="stat-reading">
        <span class="stat-value">{props.value}</span>
        <Show when={line()}>
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            <path d={line()} fill="none" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke" />
          </svg>
        </Show>
      </div>
      <div class="stat-sub">{props.sub}</div>
    </div>
  );
}
