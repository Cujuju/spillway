import { For, Show } from 'solid-js';
import { metricValue, UNCACHED_INPUT_LABEL, type Metric, type Summary } from '../lib/activityStats';
import { pct } from '../lib/format';
import { costText, formatMetric, hitRate, metricLabel } from './activityFormat';
import { HoverTip } from './ChartTip';
import { TokenCell } from './TokenCell';
import { ProviderGlyph } from './ui';
import { appLocale } from '@shared/timeFormat';

const NUMERIC_COLUMNS = ['Requests', UNCACHED_INPUT_LABEL, 'Output', 'Cache read', 'Cache write', 'Cache hit', 'API cost'];
/** Name, the numeric columns, and Share. */
const COLUMN_COUNT = NUMERIC_COLUMNS.length + 2;

/** One row of a breakdown: a model, an account, a client… */
export interface BreakdownRow {
  key: string;
  /** Unset for rows that span providers (clients); they show no glyph. */
  provider?: string;
  name: string;
  summary: Summary;
}

/** Totals per row; Share is each row's part of `metric`. `heading` names the first column. */
export function BreakdownTable(props: { heading: string; rows: BreakdownRow[]; total: Summary; metric: Metric }) {
  const share = (s: Summary) => {
    const all = metricValue(props.total, props.metric);
    return all > 0 ? metricValue(s, props.metric) / all : 0;
  };
  return (
    <table class="table dense">
      <thead>
        <tr>
          <th>{props.heading}</th><For each={NUMERIC_COLUMNS}>{(c) => <th class="num">{c}</th>}</For><th title={`Share of ${metricLabel(props.metric)}`}>Share</th>
        </tr>
      </thead>
      <tbody>
        <For each={props.rows} fallback={<tr><td colSpan={COLUMN_COUNT} class="muted">No requests in this range.</td></tr>}>
          {(r) => (
            <tr>
              <td><div class="cell-name"><Show when={r.provider}>{(p) => <ProviderGlyph provider={p()} size="sm" />}</Show><span class="tabular">{r.name || '—'}</span></div></td>
              <td class="tabular num">{r.summary.requests.toLocaleString(appLocale())}</td>
              <TokenCell v={r.summary.uncachedInputTokens} />
              <TokenCell v={r.summary.outputTokens} />
              <TokenCell v={r.summary.cachedTokens} />
              <TokenCell v={r.summary.cacheWriteTokens} provider={r.provider} />
              <td class="tabular num">{hitRate(r.summary)}</td>
              <td class="tabular num">{costText(r.summary)}</td>
              <td class="share-cell">
                <HoverTip title={r.name || 'Share'} rows={[
                  { label: 'Share', value: pct(share(r.summary) * 100, 1) },
                  { label: metricLabel(props.metric), value: formatMetric(props.metric)(r.summary) },
                  { label: 'Total', value: formatMetric(props.metric)(props.total) },
                ]} layout="block">
                  <div class="share-bar"><span style={{ width: `${share(r.summary) * 100}%` }} /></div>
                </HoverTip>
              </td>
            </tr>
          )}
        </For>
      </tbody>
    </table>
  );
}
