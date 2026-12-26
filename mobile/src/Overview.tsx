import { createEffect, createMemo, createSignal, on, Show } from 'solid-js';
import type { MobilePartDelay, MobileSnapshot } from '@shared/mobileCompanion';
import type { Theme } from '@shared/themes';
import { appLocale, appTimeZone } from '@shared/timeFormat';
import { pooledSpeed } from '@/lib/streamSpeed';
import { ActivityHeatmap } from '@/components/ActivityHeatmap';
import { ActivityRhythm } from '@/components/ActivityRhythm';
import { costText, countRows, formatMetric, hitRate, savings } from '@/components/activityFormat';
import { summarize, type Summary } from '@/lib/activityStats';
import { compactNumber, dateTime, tokPerSec, usd } from '@/lib/format';

const tokens = formatMetric('tokens');

/** Notice for a snapshot part the desktop sent stale or not at all; `part` reads mid-sentence ("pool estimates"). */
export function DelayNotice(props: { part: string; delay: MobilePartDelay }) {
  const text = () => props.delay.state === 'stale'
    ? `Desktop is busy. Showing ${props.part} from ${dateTime(props.delay.at)}.`
    : `Desktop is busy. ${props.part[0]!.toUpperCase()}${props.part.slice(1)} will load on a later refresh.`;
  return <div class="notice" role="status">{text()}</div>;
}

function Stat(props: { label: string; value: string; detail?: string }) {
  return <div class="stat"><span>{props.label}</span><strong>{props.value}</strong><Show when={props.detail}><small>{props.detail}</small></Show></div>;
}

export function Overview(props: { snapshot: MobileSnapshot; theme: Theme }) {
  const [rhythm, setRhythm] = createSignal<string>();
  const [heat, setHeat] = createSignal<string>();
  // A selected chart cell describes the old data once the snapshot or filter changes.
  createEffect(on(() => props.snapshot, () => { setRhythm(undefined); setHeat(undefined); }, { defer: true }));
  const total = createMemo(() => summarize(props.snapshot.buckets));
  const chartDetail = (title: string, summary: Summary) => `${title} · ${tokens(summary)} tokens`;
  return (
    <>
      <Show when={props.snapshot.delayed?.activity}>{(delay) => <DelayNotice part="Activity" delay={delay()} />}</Show>
      <Show when={props.snapshot.delayed?.olderActivity} fallback={
        <Show when={props.snapshot.olderActivity === 'partial' || props.snapshot.olderActivity === 'unavailable'}>
          <div class="notice">Some older Activity is missing from this range.</div>
        </Show>
      }>{(delay) => <DelayNotice part="older Activity" delay={delay()} />}</Show>
      <div class="card stats">
        <div class="stat-primary">
          <Stat label="API cost" value={costText(total())} detail={total().unpricedRequests ? 'List prices · partial' : 'At list prices'} />
          <Stat label="Tokens" value={compactNumber(total().totalTokens)} detail={`${compactNumber(total().outputTokens)} output`} />
        </div>
        <div class="stat-secondary">
          <Stat label="Requests" value={total().requests.toLocaleString(appLocale())} />
          <Stat label={pooledSpeed(total()).basis === 'estimated' ? 'Est. speed' : 'Speed'} value={tokPerSec(pooledSpeed(total()).value)} />
          <Stat label="Cache hit" value={hitRate(total())} />
          <Stat label="Cache saved" value={usd(savings(total()))} />
        </div>
      </div>
      <Show when={props.snapshot.timeZone !== appTimeZone()}>
        <p class="secondary">The range uses desktop time. Chart hours use iPhone time.</p>
      </Show>
      <section class="card chart">
        <div class="chart-heading"><h2>Token rhythm</h2></div>
        <div class="rhythm-body">
          <ActivityRhythm rows={props.snapshot.buckets} span={props.snapshot.span} now={props.snapshot.fetchedAt}
            coordinates={props.snapshot.coordinates} theme={props.theme} metric="tokens" format={tokens} tooltip={countRows}
            onSelect={(title, summary) => setRhythm(chartDetail(title, summary))} />
        </div>
        <Show when={rhythm()}><p class="chart-detail" role="status">{rhythm()}</p></Show>
      </section>
      <section class="card chart">
        <div class="chart-heading"><h2>Token heat map</h2></div>
        <div class="heat-chart-body">
          <ActivityHeatmap rows={props.snapshot.buckets} span={props.snapshot.span} metric="tokens" format={tokens} tooltip={countRows}
            onSelect={(title, summary) => setHeat(chartDetail(title, summary))} />
        </div>
        <Show when={heat()}><p class="chart-detail" role="status">{heat()}</p></Show>
      </section>
    </>
  );
}
