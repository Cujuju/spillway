import { For, Show, type JSX } from 'solid-js';
import type { CompareReport, CompareRow, DaySpan } from '@shared/activityCompare';
import { currentRates } from '@shared/modelPrices';
import type { PlanReach, QuotaWindowEstimate } from '@shared/quotaValue';
import Check from 'lucide-solid/icons/check';
import { comboRow, modelName } from '../lib/comboSelection';
import { coverageStart, daysFraction, daysOf, money, multiple, points, share, spanText } from '../lib/compareFormat';
import { compactNumber, pct, usd } from '../lib/format';
import { costText } from './activityFormat';
import { ProviderGlyph } from './ui';
import { appLocale } from '@shared/timeFormat';

const PER_MILLION = 1_000_000;
const PERCENT = 100;
/** Mean cost per request sits in fractions of a cent, so it gets a third decimal. */
const REQUEST_COST_DIGITS = 3;
const SHARE_DIGITS = 1;
const MEDIAN_DIGITS = 1;
const SMALL_QUOTA_PCT_THRESHOLD = 1;
const SMALL_QUOTA_PCT_DIGITS = 2;
const WHOLE_TASKS_FROM = 10;

/** One table row. `value` feeds the baseline comparison; without `kind` the row shows no comparison. */
interface Row {
  label: string;
  /** A short visible qualifier, such as the statistic ("median"). */
  stat?: string;
  /** What the row measures, shown on hover so the label column stays narrow. */
  hint?: string;
  text: (c: CompareRow) => JSX.Element;
  title?: (c: CompareRow) => string | undefined;
  value?: (c: CompareRow) => number | null;
  kind?: 'multiple' | 'points';
  coverage?: DaySpan | null;
}

/** A combination with no figures (pinned, but absent from this range) shows a dash. */
const dash = '—';
const rate = (n: number) => `$${n.toLocaleString(appLocale(), { maximumFractionDigits: 2 })}`;
const perTask = (c: CompareRow, f: (t: NonNullable<CompareRow['tasks']>) => number) => (c.tasks ? f(c.tasks) : null);
const perTurn = (c: CompareRow, f: (t: NonNullable<CompareRow['turns']>) => number | null) => (c.turns ? f(c.turns) : null);
const shown = (v: number | null, f: (v: number) => string) => (v === null ? dash : f(v));
const percent = (v: number | null) => shown(v, (n) => pct(n, SHARE_DIGITS));

function tierText(c: CompareRow): string {
  const { fastRequests: fast, flexRequests: flex, detailRequests: n } = c.whole;
  if (n === 0) return dash;
  const parts = [[fast, 'fast'], [flex, 'flex']].filter(([count]) => (count as number) > 0).map(([count, tier]) => `${pct(share(count as number, n)!)} ${tier}`);
  return parts.length ? parts.join(' · ') : pct(0);
}

function wholeRows(r: CompareReport): Row[] {
  const tokens = (c: CompareRow) => c.whole.promptTokens + c.whole.outputTokens;
  return [
    { label: 'Price per MTok', hint: 'List price per million tokens: input / output', text: (c) => { const p = currentRates(c.model); return p ? `${rate(p.input)} / ${rate(p.output)}` : dash; } },
    { label: 'Cache price', hint: 'List price per million tokens: cache read / 5-minute write', text: (c) => { const p = currentRates(c.model); return p ? `${usd(p.cacheRead)} / ${usd(p.cacheWrite)}` : dash; } },
    { label: 'API cost', value: (c) => c.whole.costUsd, text: (c) => usd(c.whole.costUsd), kind: 'multiple' },
    { label: 'Requests', value: (c) => c.whole.requests, text: (c) => c.whole.requests.toLocaleString(appLocale()), kind: 'multiple' },
    { label: 'Cost per request', hint: 'Mean API cost per request', value: (c) => (c.whole.requests ? c.whole.costUsd / c.whole.requests : null), text: (c) => shown(c.whole.requests ? c.whole.costUsd / c.whole.requests : null, (v) => usd(v, REQUEST_COST_DIGITS)), kind: 'multiple' },
    { label: 'Cost per MTok', hint: 'API cost per million tokens, all token types', value: (c) => (tokens(c) ? (c.whole.costUsd / tokens(c)) * PER_MILLION : null), text: (c) => shown(tokens(c) ? (c.whole.costUsd / tokens(c)) * PER_MILLION : null, (v) => usd(v)), kind: 'multiple' },
    { label: 'Cache hit', hint: 'Share of input tokens read from cache', value: (c) => share(c.whole.cachedTokens, c.whole.promptTokens), text: (c) => percent(share(c.whole.cachedTokens, c.whole.promptTokens)), kind: 'points' },
    { label: 'Failed', hint: 'Share of cost spent on failed requests', value: (c) => share(c.whole.failedCostUsd, c.whole.detailCostUsd), text: (c) => percent(share(c.whole.failedCostUsd, c.whole.detailCostUsd)), kind: 'points', coverage: r.shares },
    { label: 'Thinking', hint: 'Share of output tokens spent thinking', value: (c) => share(c.whole.thinkingTokens, c.whole.thinkingOutputTokens), text: (c) => percent(share(c.whole.thinkingTokens, c.whole.thinkingOutputTokens)), kind: 'points', coverage: r.shares },
    { label: 'Fast or flex', hint: 'Share of requests on the fast or flex tier', value: (c) => share(c.whole.fastRequests + c.whole.flexRequests, c.whole.detailRequests), text: tierText, kind: 'points', coverage: r.shares },
  ];
}

function taskRows(): Row[] {
  const median = (n: number) => n.toLocaleString(appLocale(), { maximumFractionDigits: MEDIAN_DIGITS });
  return [
    { label: 'Tasks', hint: 'Tasks, counted by root session', value: (c) => c.tasks?.tasks ?? null, text: (c) => (c.tasks?.tasks ?? 0).toLocaleString(appLocale()), kind: 'multiple' },
    { label: 'Cost per task', stat: 'median', value: (c) => perTask(c, (t) => t.medianCostUsd), text: (c) => <b>{shown(perTask(c, (t) => t.medianCostUsd), (v) => usd(v))}</b>, kind: 'multiple' },
    { label: '', stat: 'mean', value: (c) => perTask(c, (t) => t.meanCostUsd), text: (c) => shown(perTask(c, (t) => t.meanCostUsd), (v) => usd(v)), kind: 'multiple' },
    { label: '', stat: 'p90', hint: '90th percentile cost per task', value: (c) => perTask(c, (t) => t.p90CostUsd), text: (c) => shown(perTask(c, (t) => t.p90CostUsd), (v) => usd(v)), kind: 'multiple' },
    { label: 'Tokens per task', stat: 'median', value: (c) => perTask(c, (t) => t.medianTokens), text: (c) => shown(perTask(c, (t) => t.medianTokens), compactNumber), kind: 'multiple' },
    { label: 'Requests per task', stat: 'median', value: (c) => perTask(c, (t) => t.medianRequests), text: (c) => shown(perTask(c, (t) => t.medianRequests), median), kind: 'multiple' },
    { label: 'Mixed tasks', hint: 'Tasks with subagents on another combination', value: (c) => perTask(c, (t) => share(t.mixed, t.tasks)!),
      text: (c) => shown(perTask(c, (t) => t.mixed), (m) => `${m} · ${pct(share(m, c.tasks!.tasks)!)}`), kind: 'points' },
    { label: '', stat: 'other-model cost', hint: "Mixed tasks' cost on other combinations, and its share of task cost", value: (c) => perTask(c, (t) => share(t.otherCostUsd, t.costUsd) ?? 0),
      text: (c) => shown(perTask(c, (t) => t.otherCostUsd), (o) => `${usd(o)} · ${pct(share(o, c.tasks!.costUsd) ?? 0, SHARE_DIGITS)}`), kind: 'points' },
    { label: 'As subagent', hint: 'Cost as a subagent in other tasks, counted under those tasks', value: (c) => c.asSubagentCostUsd, text: (c) => `+ ${money(c.asSubagentCostUsd)}`, kind: 'multiple' },
  ];
}

function turnRows(): Row[] {
  const stepNum = (n: number) => n.toLocaleString(appLocale(), { maximumFractionDigits: MEDIAN_DIGITS });
  return [
    { label: 'Turns', hint: 'Turns, one per user prompt', value: (c) => c.turns?.turns ?? null, text: (c) => (c.turns?.turns ?? 0).toLocaleString(appLocale()), kind: 'multiple' },
    { label: 'Steps per turn', stat: 'mean', value: (c) => perTurn(c, (t) => t.meanSteps), text: (c) => <b>{shown(perTurn(c, (t) => t.meanSteps), stepNum)}</b>, kind: 'multiple' },
    { label: '', stat: 'median', value: (c) => perTurn(c, (t) => t.medianSteps), text: (c) => shown(perTurn(c, (t) => t.medianSteps), stepNum), kind: 'multiple' },
    { label: 'Thinking steps', stat: 'mean', hint: 'Thinking steps per turn', value: (c) => perTurn(c, (t) => t.meanThinkingSteps), text: (c) => <b>{shown(perTurn(c, (t) => t.meanThinkingSteps), stepNum)}</b>, kind: 'multiple' },
    { label: '', stat: 'median', hint: 'Thinking steps per turn', value: (c) => perTurn(c, (t) => t.medianThinkingSteps), text: (c) => shown(perTurn(c, (t) => t.medianThinkingSteps), stepNum), kind: 'multiple' },
  ];
}

function estimateTitle(reach: PlanReach | null, est: QuotaWindowEstimate | null): string | undefined {
  if (!reach || !est) return undefined;
  const parts = [
    `Weighted ${usd(est.usdPerFull, 0)} · median ${usd(est.medianUsdPerFull, 0)} (IQR ${usd(est.iqr[0], 0)}–${usd(est.iqr[1], 0)})`,
    `${est.intervals} clean ${est.intervals === 1 ? 'interval' : 'intervals'} (${pct(est.observedPercent, SHARE_DIGITS)} observed, ${usd(est.observedUsd)} matched)`,
  ];
  if (reach.plans.length) parts.push(`Plan: ${reach.plans.join(', ')}`);
  else if (reach.accounts > 0) parts.push(`${reach.accounts} ${reach.accounts === 1 ? 'account' : 'accounts'}`);
  if (est.unmatchedIntervals > 0) {
    parts.push(`${est.unmatchedIntervals} zero-local-spend ${est.unmatchedIntervals === 1 ? 'jump' : 'jumps'} skipped (possible other-machine or web use)`);
  }
  return parts.join('\n');
}

const weeklyQuotaPerTask = (c: CompareRow): number | null =>
  c.tasks && c.planReach?.weekly && c.planReach.weekly.usdPerFull > 0
    ? (c.tasks.medianCostUsd / c.planReach.weekly.usdPerFull) * PERCENT
    : null;

const tasksPerWeek = (c: CompareRow): number | null =>
  c.tasks && c.tasks.medianCostUsd > 0 && c.planReach?.weekly
    ? c.planReach.weekly.usdPerFull / c.tasks.medianCostUsd
    : null;

const quotaPctText = (v: number) => pct(v, v < SMALL_QUOTA_PCT_THRESHOLD ? SMALL_QUOTA_PCT_DIGITS : SHARE_DIGITS);
const tasksCountText = (v: number) => v.toLocaleString(appLocale(), { maximumFractionDigits: v >= WHOLE_TASKS_FROM ? 0 : MEDIAN_DIGITS });

function planReachRows(): Row[] {
  return [
    {
      label: 'Monthly value', hint: 'Estimated API value of a 30-day month, per account',
      value: (c) => c.planReach?.monthlyUsd ?? null,
      text: (c) => shown(c.planReach?.monthlyUsd ?? null, (v) => usd(v, 0)),
      title: (c) => estimateTitle(c.planReach, c.planReach?.weekly ?? null),
      kind: 'multiple',
    },
    {
      label: 'Weekly bucket', hint: 'Estimated API value of 100% of the weekly quota, per account',
      value: (c) => c.planReach?.weekly?.usdPerFull ?? null,
      text: (c) => shown(c.planReach?.weekly?.usdPerFull ?? null, (v) => usd(v, 0)),
      title: (c) => estimateTitle(c.planReach, c.planReach?.weekly ?? null),
      kind: 'multiple',
    },
    {
      label: '5-hour bucket', hint: 'Estimated API value of 100% of the 5-hour quota, per account',
      value: (c) => c.planReach?.fiveHour?.usdPerFull ?? null,
      text: (c) => shown(c.planReach?.fiveHour?.usdPerFull ?? null, (v) => usd(v, 0)),
      title: (c) => estimateTitle(c.planReach, c.planReach?.fiveHour ?? null),
      kind: 'multiple',
    },
    {
      label: 'Weekly % per task', hint: "The median task's share of the weekly quota",
      value: weeklyQuotaPerTask,
      text: (c) => shown(weeklyQuotaPerTask(c), quotaPctText),
      title: (c) => estimateTitle(c.planReach, c.planReach?.weekly ?? null),
      kind: 'multiple',
    },
    {
      label: 'Tasks per week', hint: 'Estimated median tasks per week, per account',
      value: tasksPerWeek,
      text: (c) => <b>{shown(tasksPerWeek(c), tasksCountText)}</b>,
      title: (c) => estimateTitle(c.planReach, c.planReach?.weekly ?? null),
      kind: 'multiple',
    },
  ];
}

/** Relative to the baseline column: a multiple, or a difference in points for shares. */
function relative(row: Row, c: CompareRow, base: CompareRow): string | null {
  if (!row.kind || !row.value) return null;
  const v = row.value(c), b = row.value(base);
  if (v === null || b === null) return null;
  if (row.kind === 'points') return points(v - b);
  return b === 0 ? null : multiple(v / b);
}

/** A row label's hover text: what it measures and, for a partly covered row, which days. */
const labelTitle = (row: Row, range: DaySpan): string | undefined =>
  [row.hint, row.coverage !== undefined ? daysOf(row.coverage, range) : undefined].filter(Boolean).join(' · ') || undefined;

export const Coverage =(props: { part: DaySpan | null; range: DaySpan }) => (
  <span class="cov" title={daysOf(props.part, props.range)}><i style={{ left: `${coverageStart(props.part, props.range)}%` }} /></span>
);

/** Shown combinations side by side: whole range from hourly totals, per task from kept requests. */
export function CompareTable(props: { report: CompareReport; shown: string[]; baseline: string | null; retentionDays: number; onBaseline: (key: string) => void }) {
  const columns = () => props.shown.map((key, i) => ({ i, key, row: comboRow(props.report, key) }));
  const base = () => columns().find((c) => c.key === props.baseline)?.row ?? columns()[0]!.row;
  const isBase = (key: string) => key === base().key;
  /** The labels, each combination's values, and a comparison column beside every combination but the baseline. */
  const span = () => 2 * props.shown.length;
  const RowView = (p: { row: Row }) => (
    <tr>
      <td class="lab" title={labelTitle(p.row, props.report.range)}>{p.row.label}<Show when={p.row.stat}><small>{p.row.stat}</small></Show>
        <Show when={p.row.coverage !== undefined}><small>({daysFraction(p.row.coverage ?? null, props.report.range)})</small></Show></td>
      <For each={columns()}>{(c) => {
        const tip = () => p.row.title?.(c.row);
        return <>
          <td class="num" classList={{ base: isBase(c.key) }} title={tip()}>{p.row.text(c.row)}</td>
          <Show when={!isBase(c.key)}><td class="rel" title={tip()}>{relative(p.row, c.row, base())}</td></Show>
        </>;
      }}</For>
    </tr>
  );
  /** The heading spans every column; its inner label pins to the left edge while the columns scroll. */
  const GroupRow = (p: { children: JSX.Element }) => (
    <tr class="group-row"><td colSpan={span()}><span class="pin">{p.children}</span></td></tr>
  );
  let corner!: HTMLTableCellElement;
  /** Focus scrolls a header into view, but the pinned labels may cover it; then align its name just past them. A whole header can exceed that space. */
  const revealPastLabels = (name: HTMLElement) => {
    if (name.getBoundingClientRect().left >= corner.getBoundingClientRect().right) return;
    name.style.scrollMarginInlineStart = `${corner.offsetWidth}px`;
    name.scrollIntoView({ block: 'nearest', inline: 'start' });
  };
  const unknown = () => props.report.unknownEffort;
  const anyUnmatched = () => columns().some((c) => (c.row.planReach?.weekly?.unmatchedIntervals ?? 0) > 0 || (c.row.planReach?.fiveHour?.unmatchedIntervals ?? 0) > 0);
  return (
    <table class="table cmp" style={{ '--combo-columns': String(props.shown.length) }}>
      <thead><tr><th ref={corner} />
        <For each={columns()}>{(c) => { let name!: HTMLSpanElement; return <>
          <th class="num combo" classList={{ base: isBase(c.key) }} tabIndex={0} role="button" aria-pressed={isBase(c.key)}
            title={isBase(c.key) ? 'Baseline: the other columns compare to this one' : 'Use as baseline'}
            onFocus={() => revealPastLabels(name)} onClick={() => props.onBaseline(c.key)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); props.onBaseline(c.key); } }}>
            <span class="n" ref={name}>
              <Show when={isBase(c.key)}><Check class="base-mark" aria-hidden="true" /></Show>
              <Show when={c.row.provider}>{(p) => <ProviderGlyph provider={p()} size="sm" />}</Show>{modelName(c.row.model)}
            </span>
            <small>{c.row.effort}</small>
          </th>
          <Show when={!isBase(c.key)}><th class="rel" aria-label={`${modelName(c.row.model)} ${c.row.effort} against the baseline`} /></Show>
        </>; }}</For>
      </tr></thead>
      <tbody>
        <GroupRow>Whole range<span class="gnote">{spanText(props.report.range)} · {props.report.range.days} days · from hourly totals</span></GroupRow>
        <For each={wholeRows(props.report)}>{(row) => <RowView row={row} />}</For>
        <GroupRow>Per task (covered days)<span class="gnote">
          {props.report.retained ? `${spanText(props.report.retained)} · ${daysOf(props.report.retained, props.report.range)}` : 'No kept requests in this range'} · requests are kept {props.retentionDays} days</span>
          <Coverage part={props.report.retained} range={props.report.range} /></GroupRow>
        <For each={taskRows()}>{(row) => <RowView row={row} />}</For>
        <GroupRow>Per turn (covered days)<span class="gnote">
          {props.report.retained ? `${spanText(props.report.retained)} · ${daysOf(props.report.retained, props.report.range)}` : 'No kept requests in this range'} · agentic steps per user prompt</span>
          <Coverage part={props.report.retained} range={props.report.range} /></GroupRow>
        <For each={turnRows()}>{(row) => <RowView row={row} />}</For>
        <GroupRow>Plan reach<span class="gnote">
          from clean quota intervals · excludes resets and zero-spend jumps{anyUnmatched() ? ' · hover for skipped jumps' : ''}</span></GroupRow>
        <For each={planReachRows()}>{(row) => <RowView row={row} />}</For>
      </tbody>
      <Show when={unknown().requests > 0}>
        <tfoot><tr><td colSpan={span()}>
          Not in any column: {unknown().requests.toLocaleString(appLocale())} requests with no recorded effort, {costText(unknown())} ({unknown().models.map((m) => `${modelName(m.model)}: ${m.requests.toLocaleString(appLocale())} requests, ${costText(m)}`).join(' · ')}).
        </td></tr></tfoot>
      </Show>
    </table>
  );
}

