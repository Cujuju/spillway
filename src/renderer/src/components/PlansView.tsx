import '../styles/plans.css';
import { For, Show } from 'solid-js';
import Gauge from 'lucide-solid/icons/gauge';
import Settings2 from 'lucide-solid/icons/settings-2';
import { PLAN_PRICES_CHECKED } from '@shared/planPrices';
import type { PlanValueGroup, PlanValueReport, PlanValueRow, PlanValueTotals } from '@shared/planValue';
import { MONTH_FROM_WEEK, type QuotaWindowEstimate } from '@shared/quotaValue';
import { appLocale } from '@shared/timeFormat';
import { providerLabel } from '@shared/trayValues';
import { dayLabel, pct, usd } from '../lib/format';
import { openSettings } from '../store';
import { HoverTip, type TipRow } from './ChartTip';
import { Notice, ProviderGlyph } from './ui';

const ICON_PX = 14;
const EMPTY_ICON_PX = 18;
const PERCENT = 100;
/** Whole dollars: the estimates come from whole-percent quota readings. */
const DOLLAR_DIGITS = 0;
const MULTIPLE_DIGITS = 1;
const SESSIONS_DIGITS = 1;
const DASH = '—';
/** A non-breaking hyphen, so the narrow column header never splits after "5-". */
const FIVE_HOUR = '5\u2011hour';
/** A value multiple under 1× means paying the API per request would cost less than the plan. */
const BREAK_EVEN = 1;
const NO_ESTIMATE = 'Not enough clean history yet: the window must move a few percent while the proxy logs its requests.';

const below = (v: number | null) => v !== null && v < BREAK_EVEN;
const formatMultiple = (v: number, roundingMode: 'floor' | 'halfExpand') => v.toLocaleString(appLocale(), { maximumFractionDigits: MULTIPLE_DIGITS, roundingMode });
/** Rounds down only when a below-break-even multiple would otherwise read as 1×. */
const multiple = (v: number | null) => {
  if (v === null) return DASH;
  const rounded = formatMultiple(v, 'halfExpand');
  return `${below(v) && rounded === formatMultiple(BREAK_EVEN, 'halfExpand') ? formatMultiple(v, 'floor') : rounded}×`;
};
const dollars = (v: number | null) => (v === null ? DASH : usd(v, DOLLAR_DIGITS));
const share = (v: number) => pct(v * PERCENT);
const plural = (n: number, one: string, many: string) => `${n.toLocaleString(appLocale())} ${n === 1 ? one : many}`;
/** Says which accounts a total's value multiple covers when it isn't all of them. */
const coverage = (t: PlanValueTotals): string | undefined => {
  if (t.valued === t.accounts) return undefined;
  return t.valued === 0 ? 'Needs a price and a measured week' : `Across ${t.valued} of ${plural(t.accounts, 'account', 'accounts')} with a price and a measured week`;
};
const barWidth = (v: number) => `${Math.min(PERCENT, Math.max(0, v * PERCENT)).toFixed(1)}%`;
const monthRows = (v: PlanValueRow | PlanValueTotals): TipRow[] => [
  { label: 'So far', value: usd(v.monthToDateUsd) },
  { label: 'Projected', value: dollars(v.projectedMonthUsd) },
  ...(v.projectedShare === null ? [] : [{ label: 'Of capacity', value: share(v.projectedShare) }]),
];
/** The largest figure any account bar draws, so every account shares one scale. */
const trackScale = (r: PlanValueReport): number =>
  Math.max(0, ...r.groups.flatMap((g) => g.rows.flatMap((a) => [a.monthlyCapacityUsd ?? 0, a.price?.usdPerMonth ?? 0, a.projectedMonthUsd ?? a.monthToDateUsd])));

function estimateRows(e: QuotaWindowEstimate): TipRow[] {
  const rows: TipRow[] = [
    { label: 'Weighted', value: usd(e.usdPerFull, DOLLAR_DIGITS) },
    { label: 'Median', value: usd(e.medianUsdPerFull, DOLLAR_DIGITS) },
    { label: 'Middle half', value: `${usd(e.iqr[0], DOLLAR_DIGITS)} – ${usd(e.iqr[1], DOLLAR_DIGITS)}` },
    { label: 'Clean intervals', value: e.intervals.toLocaleString(appLocale()) },
    { label: 'Quota observed', value: pct(e.observedPercent) },
    { label: 'Spend matched', value: usd(e.observedUsd) },
  ];
  if (e.unmatchedIntervals > 0) rows.push({ label: 'Skipped jumps', value: e.unmatchedIntervals.toLocaleString(appLocale()) });
  return rows;
}

/** One window's API value; the tooltip explains the estimate. */
function BucketCell(props: { title: string; estimate: QuotaWindowEstimate | null }) {
  return (
    <td class="tabular num">
      <Show when={props.estimate} fallback={<span class="muted" title={NO_ESTIMATE}>{DASH}</span>}>
        {(e) => (
          <HoverTip title={props.title} rows={estimateRows(e())}
            note={e().unmatchedIntervals > 0 ? 'Skipped jumps moved the window with no local spend, likely use on another machine or the web.' : undefined}>
            {usd(e().usdPerFull, DOLLAR_DIGITS)}
          </HoverTip>
        )}
      </Show>
    </td>
  );
}

/** Projected API value this month; the tooltip splits it into spend so far and projection. */
function MonthCell(props: { v: PlanValueRow | PlanValueTotals }) {
  return (
    <td class="tabular num">
      <HoverTip title="This month" rows={monthRows(props.v)} note={props.v.projectedMonthUsd === null ? 'Projection starts after the month’s first full day.' : undefined}>
        {dollars(props.v.projectedMonthUsd ?? props.v.monthToDateUsd)}
      </HoverTip>
    </td>
  );
}

/** Monthly capacity: a track cell, then the figure. Account rows draw it against the plan price and this month's use, on the table's shared scale. */
function CapacityCells(props: { v: PlanValueRow | PlanValueTotals; price: number | null; scale?: number }) {
  // A zero scale means every drawn value is zero: draw them at the origin.
  const at = (usd: number) => barWidth(props.scale! > 0 ? usd / props.scale! : 0);
  const rows = (): TipRow[] => [
    { label: 'Plan price', value: dollars(props.price) },
    { label: 'Monthly capacity', value: dollars(props.v.monthlyCapacityUsd) },
    ...monthRows(props.v),
  ];
  return (
    <>
      <td class="plans-track-cell" classList={{ below: below(props.v.valueMultiple) }}>
        <Show when={props.scale !== undefined}>
          <HoverTip title="Capacity against price" rows={rows()} layout="block">
            {/* Capacity draws over the use fills, so its outline shows even when use passes it. */}
            <span class="plans-track" aria-hidden="true">
              <Show when={props.v.projectedMonthUsd !== null}><span class="plans-track-projected" style={{ width: at(props.v.projectedMonthUsd!) }} /></Show>
              <span class="plans-track-used" style={{ width: at(props.v.monthToDateUsd) }} />
              <Show when={props.v.monthlyCapacityUsd !== null}><span class="plans-track-capacity" style={{ width: at(props.v.monthlyCapacityUsd!) }} /></Show>
              <Show when={props.price !== null}><span class="plans-track-price" style={{ left: at(props.price!) }} /></Show>
            </span>
          </HoverTip>
        </Show>
      </td>
      <td class="tabular num">{dollars(props.v.monthlyCapacityUsd)}</td>
    </>
  );
}

/** Columns after the name; `buckets` is set on account rows, whose bucket cells explain their estimate and whose capacity draws a bar. */
function ValueCells(props: { v: PlanValueRow | PlanValueTotals; price: number | null; overridden?: boolean; scale?: number; buckets?: { fiveHour: QuotaWindowEstimate | null; weekly: QuotaWindowEstimate | null } }) {
  const totals = () => props.v as PlanValueTotals;
  return (
    <>
      <Show when={props.buckets} fallback={<><td class="tabular num">{dollars(totals().fiveHourUsd)}</td><td class="tabular num">{dollars(totals().weeklyUsd)}</td></>}>
        {(b) => <><BucketCell title="5-hour bucket" estimate={b().fiveHour} /><BucketCell title="Weekly bucket" estimate={b().weekly} /></>}
      </Show>
      <td class="tabular num">{props.v.sessionsPerWeek === null ? DASH : props.v.sessionsPerWeek.toLocaleString(appLocale(), { maximumFractionDigits: SESSIONS_DIGITS })}</td>
      <td class="tabular num" title={props.overridden ? 'Your price, from Settings → Plan prices' : undefined}>
        <Show when={props.price !== null} fallback={<span class="muted" title="No bundled price. Set one in Settings → Plan prices.">{DASH}</span>}>
          {usd(props.price!, DOLLAR_DIGITS)}<Show when={props.overridden}><span class="plans-override">*</span></Show>
        </Show>
      </td>
      <CapacityCells v={props.v} price={props.price} scale={props.scale} />
      <td class="tabular num plans-multiple" classList={{ below: below(props.v.valueMultiple) }}
        title={('valued' in props.v ? coverage(props.v) : undefined) ?? (below(props.v.valueMultiple) ? 'The API would cost less than this plan' : undefined)}>
        {multiple(props.v.valueMultiple)}
      </td>
      <MonthCell v={props.v} />
    </>
  );
}

function AccountCells(props: { a: PlanValueRow; scale: number }) {
  return <ValueCells v={props.a} price={props.a.price?.usdPerMonth ?? null} overridden={props.a.price?.source === 'override'} scale={props.scale} buckets={{ fiveHour: props.a.fiveHour, weekly: props.a.weekly }} />;
}

const planName = (g: PlanValueGroup) => `${providerLabel(g.provider)} ${g.planLabel ?? '(plan not reported)'}`;

function Stat(props: { label: string; value: string; sub: string; title?: string; lead?: boolean; below?: boolean }) {
  return (
    <div class="stat-cell" classList={{ 'plans-lead': props.lead, below: props.below }} title={props.title}>
      <div class="stat-label">{props.label}</div>
      <div class="stat-value">{props.value}</div>
      <div class="stat-sub truncate">{props.sub}</div>
    </div>
  );
}

/** Activity → Plans: the API value each subscription account, plan and provider holds, against what it costs. */
export function PlansView(props: { report: PlanValueReport | null | undefined }) {
  const monthName = (r: PlanValueReport) => new Date(r.month.from).toLocaleDateString(appLocale(), { month: 'long' });
  return (
    <div class="plans">
      <Show when={props.report === null}>
        <Notice tone="error">Couldn’t load plan values.</Notice>
      </Show>
      <Show when={props.report}>
        {(r) => (
          <Show when={r().groups.length > 0} fallback={
            <div class="card plans-empty">
              <Gauge size={EMPTY_ICON_PX} />
              <div>
                <h3>No subscription accounts</h3>
                <p class="muted">Plans compares each subscription login’s quota with API prices. Add a Claude, Codex or Antigravity login on the Providers page.</p>
              </div>
            </div>
          }>
            <div class="card stat-strip">
              <Stat label="Value multiple" lead below={below(r().total.valueMultiple)} value={multiple(r().total.valueMultiple)}
                sub={coverage(r().total) ?? 'Monthly capacity ÷ plan prices'}
                title="API value a month of quota holds, per dollar the plans cost" />
              <Stat label="Monthly capacity" value={dollars(r().total.monthlyCapacityUsd)}
                sub={`${dollars(r().total.monthlyCapacityUsd === null ? null : r().total.monthlyCapacityUsd! / MONTH_FROM_WEEK)} a week · ${plural(r().total.accounts, 'account', 'accounts')}`}
                title="Account-wide weekly buckets × 30 ÷ 7, at API list prices" />
              <Stat label="Plans cost" value={r().total.priceUsd === null ? DASH : `${usd(r().total.priceUsd!, DOLLAR_DIGITS)}/mo`}
                sub={r().total.unpriced ? `${plural(r().total.unpriced, 'account', 'accounts')} unpriced` : `Prices checked ${dayLabel(PLAN_PRICES_CHECKED)}`} />
              <Stat label={`${monthName(r())} projected`} value={dollars(r().total.projectedMonthUsd)}
                sub={`${usd(r().total.monthToDateUsd, DOLLAR_DIGITS)} so far${r().total.projectedShare === null ? '' : ` · ${share(r().total.projectedShare!)} of capacity`}`} />
            </div>

            <section class="card table-card">
              <div class="plans-table-head">
                <h2 class="section-label">By plan</h2>
                <span class="chart-head-note">API list-price value of each account’s quota</span>
                <span class="plans-legend" aria-hidden="true">
                  <span><i class="plans-track-capacity" />Monthly capacity</span>
                  <span><i class="plans-track-used" />Used this month</span>
                  <span><i class="plans-track-projected" />Projected</span>
                  <span><i class="plans-track-price" />Plan price</span>
                </span>
                <button class="btn ghost" type="button" onClick={() => openSettings('planPrices')}><Settings2 size={ICON_PX} />Plan prices</button>
              </div>
              <table class="table dense plans-table">
                <thead>
                  <tr>
                    <th>Account</th>
                    <th class="num" title="API value of 100% of the 5-hour window">{FIVE_HOUR}</th>
                    <th class="num" title="API value of 100% of the weekly window">Weekly</th>
                    <th class="num" title="Full 5-hour sessions one week holds">Sessions/wk</th>
                    <th class="num" title="Subscription price per month">Price</th>
                    <th class="num plans-capacity" colSpan={2} title="Weekly × 30 ÷ 7, drawn against the plan price and this month’s use">Monthly capacity</th>
                    <th class="num" title="Monthly capacity ÷ price">Value</th>
                    <th class="num" title="API value used this month, projected to month end">This month</th>
                  </tr>
                </thead>
                <tbody>
                  <For each={r().groups}>
                    {(g) => (
                      <>
                        {/* A one-account plan is a single row: its subtotal would repeat the account. */}
                        <Show when={g.rows.length > 1} fallback={
                          <tr>
                            <td class="fill" title={g.rows[0]!.label}>
                              <div class="cell-name">
                                <ProviderGlyph provider={g.provider} size="sm" />
                                <span>{planName(g)}</span>
                                <span class="plans-account">{g.rows[0]!.label}</span>
                              </div>
                            </td>
                            <AccountCells a={g.rows[0]!} scale={trackScale(r())} />
                          </tr>
                        }>
                          <tr class="group-row">
                            <td>
                              <div class="cell-name">
                                <ProviderGlyph provider={g.provider} size="sm" />
                                <span>{planName(g)}</span>
                                <span class="plans-account">{plural(g.total.accounts, 'account', 'accounts')}</span>
                              </div>
                            </td>
                            <ValueCells v={g.total} price={g.total.priceUsd} />
                          </tr>
                          <For each={g.rows}>
                            {(a) => (
                              <tr class="child-row">
                                <td class="fill" title={a.label}><div class="cell-name"><span>{a.label}</span></div></td>
                                <AccountCells a={a} scale={trackScale(r())} />
                              </tr>
                            )}
                          </For>
                        </Show>
                      </>
                    )}
                  </For>
                  <tr class="group-row plans-total">
                    <td>All plans</td>
                    <ValueCells v={r().total} price={r().total.priceUsd} />
                  </tr>
                </tbody>
              </table>
            </section>
          </Show>
        )}
      </Show>
    </div>
  );
}
