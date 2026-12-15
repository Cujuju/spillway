import '../styles/plans.css';
import { createMemo, createSignal, For, Show } from 'solid-js';
import Gauge from 'lucide-solid/icons/gauge';
import Link2 from 'lucide-solid/icons/link-2';
import Settings2 from 'lucide-solid/icons/settings-2';
import { PLAN_PRICES_CHECKED } from '@shared/planPrices';
import { isSubscriptionLogin, QUOTA_HISTORY_DAYS, type PlanValueGroup, type PlanValueReport, type PlanValueRow } from '@shared/planValue';
import type { QuotaWindowEstimate } from '@shared/quotaValue';
import { appLocale } from '@shared/timeFormat';
import { providerLabel } from '@shared/trayValues';
import { dayLabel, pct, usd } from '../lib/format';
import { openSettings, settings, snapshot } from '../store';
import { HoverTip, type TipRow } from './ChartTip';
import { PlanAccountLinks } from './PlanAccountLinks';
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
const NO_ESTIMATE = 'Waiting for quota changes that match priced requests in Spillway.';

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
const sourceName = { off: 'This device', ok: 'ClickHouse + local', partial: 'Partial history', unavailable: 'This device' };
const barWidth = (v: number) => `${Math.min(PERCENT, Math.max(0, v * PERCENT)).toFixed(1)}%`;
const monthRows = (v: PlanValueRow): TipRow[] => [
  { label: 'So far', value: usd(v.monthToDateUsd) },
  { label: 'Projected', value: dollars(v.projectedMonthUsd) },
  ...(v.projectedShare === null ? [] : [{ label: 'Of capacity', value: share(v.projectedShare) }]),
];
/** The largest figure any account bar draws, so every account shares one scale. */
const trackScale = (r: PlanValueReport): number =>
  Math.max(0, ...r.groups.flatMap((g) => g.rows.flatMap((a) => [a.monthlyCapacityUsd ?? 0, a.price?.usdPerMonth ?? 0, a.projectedMonthUsd ?? a.monthToDateUsd])));

function estimateRows(e: QuotaWindowEstimate): TipRow[] {
  const rows: TipRow[] = [
    { label: 'API value per 100%', value: usd(e.usdPerFull, DOLLAR_DIGITS) },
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
            note={e().unmatchedIntervals > 0 ? 'Skipped quota increases had no matching spend in Spillway.' : undefined}>
            {usd(e().usdPerFull, DOLLAR_DIGITS)}
          </HoverTip>
        )}
      </Show>
    </td>
  );
}

/** Projected API value this month; the tooltip splits it into spend so far and projection. */
function MonthCell(props: { v: PlanValueRow }) {
  return (
    <td class="tabular num">
      <HoverTip title="This month" rows={monthRows(props.v)} note={props.v.projectedMonthUsd === null ? 'Projection starts after the month’s first full day.' : 'Includes usage after early resets.'}>
        {dollars(props.v.projectedMonthUsd ?? props.v.monthToDateUsd)}
      </HoverTip>
    </td>
  );
}

/** The shared scale lets accounts be compared directly. */
function CapacityCells(props: { v: PlanValueRow; price: number | null; scale: number }) {
  // A zero scale means every drawn value is zero: draw them at the origin.
  const at = (usd: number) => barWidth(props.scale > 0 ? usd / props.scale : 0);
  const rows = (): TipRow[] => [
    { label: 'Plan price', value: dollars(props.price) },
    { label: 'Monthly capacity', value: dollars(props.v.monthlyCapacityUsd) },
    ...monthRows(props.v),
  ];
  return (
    <>
      <td class="plans-track-cell" classList={{ below: below(props.v.valueMultiple) }}>
        <HoverTip title="Capacity against price" rows={rows()} layout="block" note="Weekly API value × 30 ÷ 7. Assumes no extra resets.">
          {/* Capacity draws over the use fills, so its outline shows even when use passes it. */}
          <span class="plans-track" aria-hidden="true">
            <Show when={props.v.projectedMonthUsd !== null}><span class="plans-track-projected" style={{ width: at(props.v.projectedMonthUsd!) }} /></Show>
            <span class="plans-track-used" style={{ width: at(props.v.monthToDateUsd) }} />
            <Show when={props.v.monthlyCapacityUsd !== null}><span class="plans-track-capacity" style={{ width: at(props.v.monthlyCapacityUsd!) }} /></Show>
            <Show when={props.price !== null}><span class="plans-track-price" style={{ left: at(props.price!) }} /></Show>
          </span>
        </HoverTip>
      </td>
      <td class="tabular num">{dollars(props.v.monthlyCapacityUsd)}</td>
    </>
  );
}

function AccountCells(props: { v: PlanValueRow; scale: number }) {
  const price = () => props.v.price?.usdPerMonth ?? null;
  return (
    <>
      <BucketCell title="5-hour bucket" estimate={props.v.fiveHour} />
      <BucketCell title="Weekly bucket" estimate={props.v.weekly} />
      <td class="tabular num">{props.v.sessionsPerWeek === null ? DASH : props.v.sessionsPerWeek.toLocaleString(appLocale(), { maximumFractionDigits: SESSIONS_DIGITS })}</td>
      <td class="tabular num" title={props.v.price?.source === 'override' ? 'Your price, from Settings → Plan prices' : undefined}>
        <Show when={price() !== null} fallback={<span class="muted" title="No bundled price. Set one in Settings → Plan prices.">{DASH}</span>}>
          {usd(price()!, DOLLAR_DIGITS)}<Show when={props.v.price?.source === 'override'}><span class="plans-override">*</span></Show>
        </Show>
      </td>
      <CapacityCells v={props.v} price={price()} scale={props.scale} />
      <td class="tabular num plans-multiple" classList={{ below: below(props.v.valueMultiple) }}
        title={below(props.v.valueMultiple) ? 'The API would cost less than this plan' : undefined}>
        {multiple(props.v.valueMultiple)}
      </td>
      <MonthCell v={props.v} />
    </>
  );
}

const planName = (g: PlanValueGroup) => `${providerLabel(g.provider)} ${g.planLabel ?? '(plan not reported)'}`;

function Stat(props: { label: string; value: string; sub: string; title?: string }) {
  return (
    <div class="stat-cell" title={props.title}>
      <div class="stat-label">{props.label}</div>
      <div class="stat-value">{props.value}</div>
      <div class="stat-sub truncate">{props.sub}</div>
    </div>
  );
}

/** Activity → Plans compares each subscription account's measured API value with its price. */
export function PlansView(props: { report: PlanValueReport | null | undefined; remotePending?: boolean; onRetry?: () => void }) {
  const monthName = (r: PlanValueReport) => new Date(r.month.from).toLocaleDateString(appLocale(), { month: 'long' });
  const scale = createMemo(() => (props.report ? trackScale(props.report) : 0));
  const [showLinks, setShowLinks] = createSignal(false);
  const savedAliasCount = createMemo(() => Object.keys(settings().activity.planAccountAliases).length);
  const subscriptionAccounts = createMemo(() =>
    (snapshot()?.credentials ?? []).filter(isSubscriptionLogin).map((c) => ({
      id: c.id, authIndex: c.authIndex, provider: c.provider, label: c.label, plan: c.plan,
    })));
  const unmatchedRequests = (r: PlanValueReport) => r.unmatched.reduce((sum, u) => sum + u.requests, 0);
  return (
    <div class="plans">
      <Show when={props.report === undefined}>
        <div class="card plans-empty" role="status" aria-live="polite">
          <Gauge size={EMPTY_ICON_PX} />
          <div>
            <h3>Loading plan values…</h3>
            <p class="muted">Measuring subscription quota against matched Spillway spend.</p>
          </div>
        </div>
      </Show>
      <Show when={props.report === null}>
        <Notice tone="error">
          <span class="plans-notice-text">Couldn’t load plan values.</span>
          <Show when={props.onRetry}><button class="btn ghost" type="button" onClick={() => props.onRetry?.()}>Retry</button></Show>
        </Notice>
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
            <Show when={r().source === 'unavailable'}>
              <Notice tone="warn">
                <span class="plans-notice-text">ClickHouse is unavailable. Estimates and usage cover this device only.</span>
                <Show when={props.onRetry}><button class="btn ghost" type="button" onClick={() => props.onRetry?.()}>Retry</button></Show>
              </Notice>
            </Show>
            <Show when={r().source === 'partial'}>
              <Notice tone="warn">
                <span class="plans-notice-text">
                  <Show when={r().unmatched.length > 0} fallback="Some ClickHouse requests could not be matched to an account and were left out.">
                    {plural(unmatchedRequests(r()), 'ClickHouse request', 'ClickHouse requests')} from {plural(r().unmatched.length, 'unmatched account', 'unmatched accounts')} could not be matched and were left out.
                  </Show>
                </span>
                <Show when={r().unmatched.length > 0}>
                  <button class="btn ghost" type="button" onClick={() => setShowLinks((open) => !open)}>
                    {showLinks() ? 'Hide' : 'Match accounts'}
                  </button>
                </Show>
              </Notice>
            </Show>
            <Show when={showLinks() && (r().unmatched.length > 0 || savedAliasCount() > 0)}>
              <PlanAccountLinks unmatched={r().unmatched} sourceLabels={r().sourceLabels} accounts={subscriptionAccounts()} />
            </Show>
            <div class="card stat-strip">
              <Stat label="Usage source"
                value={props.remotePending ? 'Syncing ClickHouse…' : sourceName[r().source]}
                sub={`Matched spend · last ${QUOTA_HISTORY_DAYS} days`} />
              <Stat label="Plans cost" value={r().total.priceUsd === null ? DASH : `${usd(r().total.priceUsd!, DOLLAR_DIGITS)}/mo`}
                sub={r().total.unpriced ? `${plural(r().total.unpriced, 'account', 'accounts')} unpriced` : `Prices checked ${dayLabel(PLAN_PRICES_CHECKED)}`} />
              <Stat label={`${monthName(r())} projected`} value={dollars(r().total.projectedMonthUsd)}
                sub={`${usd(r().total.monthToDateUsd, DOLLAR_DIGITS)} so far · includes resets`} />
            </div>

            <section class="card table-card">
              <div class="plans-table-head">
                <h2 class="section-label">By account</h2>
                <span class="chart-head-note">30 days without extra resets</span>
                <span class="plans-legend" aria-hidden="true">
                  <span><i class="plans-track-capacity" />Monthly capacity</span>
                  <span><i class="plans-track-used" />Used this month</span>
                  <span><i class="plans-track-projected" />Projected</span>
                  <span><i class="plans-track-price" />Plan price</span>
                </span>
                <Show when={savedAliasCount() > 0}>
                  <button class="btn ghost" type="button" onClick={() => setShowLinks((open) => !open)}>
                    <Link2 size={ICON_PX} />Account links ({savedAliasCount()})
                  </button>
                </Show>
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
                    <th class="num plans-capacity" colSpan={2} title="Matched weekly API value × 30 ÷ 7, without extra resets">Monthly capacity</th>
                    <th class="num" title="Monthly capacity ÷ price">Value</th>
                    <th class="num" title="API value used this month, including resets, projected to month end">This month</th>
                  </tr>
                </thead>
                <tbody>
                  <For each={r().groups}>
                    {(g) => (
                      <For each={g.rows}>
                        {(a) => (
                          <tr>
                            <td class="fill" title={a.label}>
                              <div class="cell-name">
                                <ProviderGlyph provider={g.provider} size="sm" />
                                <span>{planName(g)}</span>
                                <span class="plans-account">{a.label}</span>
                              </div>
                            </td>
                            <AccountCells v={a} scale={scale()} />
                          </tr>
                        )}
                      </For>
                    )}
                  </For>
                </tbody>
              </table>
            </section>
          </Show>
        )}
      </Show>
    </div>
  );
}
