import { HoverTip } from './ChartTip';
import { createMemo, createSignal, For, onCleanup, onMount } from 'solid-js';
import type { ActivityScope } from '@shared/activityScope';
import type { ActivityDayTotal } from '@shared/types';
import { UNCACHED_INPUT_LABEL, type Summary } from '../lib/activityStats';
import { periodTotals, periodLabel, TOTALS_PERIODS, type TotalsPeriod } from '../lib/totalsPeriod';
import { exactCount } from '../lib/format';
import { costText } from './activityFormat';
import { TokenCell } from './TokenCell';
import { ProviderGlyph } from './ui';
import { createActivityReload } from '../lib/activityReload';

const COLUMN_COUNT = 9;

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
export function ActivityTotals(props: { account: (authIndex: string | null) => string; scope: ActivityScope; period: TotalsPeriod }) {
  const [totals, setTotals] = createSignal<ActivityDayTotal[]>([]);
  const load = () => void window.api.activityTotals().then(setTotals);
  const reload = createActivityReload(load);
  onMount(reload.refresh);
  onCleanup(window.api.onActivityReset(reload.refresh));
  onCleanup(window.api.onActivity(reload.schedule));
  onCleanup(reload.cancel);

  const days = createMemo<ReturnType<typeof periodTotals>>((previous) =>
    periodTotals(totals(), props.scope, props.period, previous));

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
        <For each={days()} fallback={<tr><td colSpan={COLUMN_COUNT} class="muted">{props.scope.accounts === null && props.scope.clients === null ? 'No requests recorded yet.' : 'No requests match these filters.'}</td></tr>}>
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
      </tbody>
    </table>
    </div>
  );
}
