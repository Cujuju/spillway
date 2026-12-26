import { HoverTip } from './ChartTip';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { ActivityScope } from '@shared/activityScope';
import type { ActivityDayTotal } from '@shared/types';
import { UNCACHED_INPUT_LABEL, type Summary } from '../lib/activityStats';
import { periodTotals, periodLabel, TOTALS_PERIODS, type TotalsPeriod } from '../lib/totalsPeriod';
import { exactCount } from '../lib/format';
import { viewportRows } from '../lib/requestRows';
import { costText } from './activityFormat';
import { TokenCell } from './TokenCell';
import { ProviderGlyph } from './ui';

const COLUMN_COUNT = 9;
/** Start the next batch a quarter viewport before the last built row reaches the screen. */
const ROW_LOOKAHEAD = '25%';

/** `provider` is unset on a day row, which sums every provider. */
function CountCells(props: { c: Summary; provider?: string }) {
  return (
    <>
      <td class="tabular num">{exactCount(props.c.requests)}</td>
      <td class="tabular num" classList={{ zero: !props.c.failed }}>{exactCount(props.c.failed)}</td>
      <TokenCell v={props.c.uncachedInputTokens} />
      <TokenCell v={props.c.outputTokens} />
      <TokenCell v={props.c.cachedTokens} />
      <TokenCell v={props.c.cacheWriteTokens} provider={props.provider} />
      <td class="tabular num">
        <HoverTip title="API cost" rows={[
          { label: 'Estimate', value: costText(props.c) },
          { label: 'Requests excluded', value: exactCount(props.c.unpricedRequests) },
          { label: 'Reason', value: 'Models without a price' },
        ]}>{costText(props.c)}</HoverTip>
      </td>
    </>
  );
}

/** Totals for `scope` per day, week, month or year, newest first, broken down by account and model. */
export function ActivityTotals(props: { totals: ActivityDayTotal[]; account: (authIndex: string | null) => string; scope: ActivityScope; period: TotalsPeriod }) {
  const days = createMemo<ReturnType<typeof periodTotals>>((previous) =>
    periodTotals(props.totals, props.scope, props.period, previous));

  const [limit, setLimit] = createSignal(viewportRows(window.innerHeight));
  /** Whole periods, newest first, until they fill `limit` rows. */
  const shown = createMemo(() => {
    let rows = 0;
    const end = days().findIndex((d) => (rows += d.rows.length + 1) >= limit());
    return end < 0 ? days() : days().slice(0, end + 1);
  });
  const rowCount = (list: ReturnType<typeof periodTotals>) => list.reduce((n, d) => n + d.rows.length + 1, 0);
  const unbuilt = createMemo(() => rowCount(days().slice(shown().length)));
  /** Average height of the built rows; reserves the rest's, so the scrollbar spans every period. */
  const [rowPx, setRowPx] = createSignal(0);
  const watchEnd = (el: HTMLElement) => createEffect(() => {
    limit();
    // Observing again reports at once, so a jump past the built rows fills up to the window.
    const observer = new IntersectionObserver((entries) => {
      const { boundingClientRect: end, intersectionRect: near, isIntersecting } = entries.at(-1)!;
      const height = (end.top - el.parentElement!.getBoundingClientRect().top) / rowCount(shown());
      if (!(height > 0)) return;
      setRowPx(height);
      if (isIntersecting) setLimit((n) => n + Math.max(viewportRows(window.innerHeight), Math.ceil((near.bottom - end.top) / height)));
    }, { scrollMargin: ROW_LOOKAHEAD });
    observer.observe(el);
    onCleanup(() => observer.disconnect());
  });

  const maxCost = createMemo(() => days().reduce((max, d) => Math.max(max, d.total.costUsd), 0));

  return (
    <div class="card table-card">
    <table class="table dense">
      <thead>
        <tr>
          <th>{TOTALS_PERIODS.find((p) => p.value === props.period)?.label} / account</th>
          <th>Model · relative API cost</th>
          <th class="num">Requests</th>
          <th class="num">Failed</th>
          <th class="num">{UNCACHED_INPUT_LABEL}</th>
          <th class="num">Output</th>
          <th class="num">Cache read</th>
          <th class="num">Cache write</th>
          <th class="num" title="At API list prices">API cost</th>
        </tr>
      </thead>
      <tbody>
        <For each={shown()} fallback={<tr><td colSpan={COLUMN_COUNT} class="muted">{props.scope.accounts === null && props.scope.clients === null ? 'No requests recorded yet.' : 'No requests match these filters.'}</td></tr>}>
          {(d) => (
            <>
              <tr class="group-row">
                <td colSpan={2}>
                  <div class="period-summary">
                    {periodLabel(d.key, props.period)}
                    <span class="period-scale" aria-hidden="true">
                      <span style={{ width: maxCost() ? `${100 * d.total.costUsd / maxCost()}%` : '0%' }} />
                    </span>
                  </div>
                </td>
                <CountCells c={d.total} />
              </tr>
              <For each={d.rows}>
                {(r) => (
                  <tr class="child-row">
                    <td class="fill" title={props.account(r.authIndex)}>
                      <div class="cell-name">
                        <ProviderGlyph provider={r.provider} size="sm" />
                        <span>{props.account(r.authIndex)}</span>
                      </div>
                    </td>
                    <td class="tabular" title={`Requested: ${r.model || 'Unknown'}; effective: ${r.effectiveModel ?? 'Unknown'}`}>{(r.effectiveModel ?? r.model) || '—'} · {r.reasoningEffort ?? 'Unknown effort'}</td>
                    <CountCells c={r.summary} provider={r.provider} />
                  </tr>
                )}
              </For>
            </>
          )}
        </For>
        <Show when={unbuilt()}><tr ref={watchEnd} style={{ height: `${unbuilt() * rowPx()}px` }}><td colSpan={COLUMN_COUNT} class="older-note">Loading older…</td></tr></Show>
      </tbody>
    </table>
    </div>
  );
}
