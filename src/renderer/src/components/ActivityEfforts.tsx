import { For } from 'solid-js';
import { pooledTokPerSec } from '@shared/decodeSpeed';
import { timingMean, type ModelEffortRow } from '../lib/activityStats';
import { compactNumber, tokPerSec } from '../lib/format';
import { costText } from './activityFormat';
import { InfoTip } from './ChartTip';
import { ProviderGlyph } from './ui';
import { appLocale } from '@shared/timeFormat';

const mean = (sum: number, count: number) => {
  const ms = timingMean(sum, count);
  return ms === null ? '—' : `${(ms / 1000).toFixed(2)} s`;
};

const ABOUT_ROWS = [
  { label: 'Scope', value: 'Time frame and filters above' },
  { label: 'Timings', value: 'Successful proxy attempts' },
  { label: 'Speed', value: 'Estimated stream throughput on streamed proxy attempts' },
  { label: 'n', value: 'Samples behind each mean' },
  { label: 'Unknown effort', value: 'Older and local-log requests' },
];

/** Info icon for the tile header. */
export const EffortsInfo = () => <InfoTip title="Model and effort" rows={ABOUT_ROWS} />;

/** Uses the overview's exact range and filters, with durable sums rather than means of hourly means. */
export function EffortsTable(props: { rows: ModelEffortRow[] }) {
  return (
    <table class="table dense">
      <thead><tr><th>Effective model</th><th>Effort</th><th class="num">Requests</th><th class="num">Input</th><th class="num">Output</th><th class="num">Cache read</th><th class="num">Cache write</th><th class="num">API cost</th><th class="num">Mean first token</th><th class="num">Mean total time</th><th class="num" title="Estimated stream throughput: output tokens / (total − first token). Includes pre-token wait where TTFT marks the first byte.">Avg speed</th></tr></thead>
      <tbody>
        <For each={props.rows} fallback={<tr><td colSpan={11} class="muted">No requests match this range and filters.</td></tr>}>
          {(r) => <tr>
            <td><div class="cell-name"><ProviderGlyph provider={r.provider} size="sm" /><span>{r.model || 'Unknown'}{!r.effectiveKnown && <span class="muted"> (requested; effective unknown)</span>}</span></div></td>
            <td>{r.effort ?? 'Unknown'}</td>
            <td class="tabular num">{r.summary.requests.toLocaleString(appLocale())}<div class="muted">{r.summary.failed.toLocaleString(appLocale())} failed</div></td>
            <td class="tabular num">{compactNumber(r.summary.inputTokens)}</td>
            <td class="tabular num">{compactNumber(r.summary.outputTokens)}</td>
            <td class="tabular num">{compactNumber(r.summary.cachedTokens)}</td>
            <td class="tabular num">{compactNumber(r.summary.cacheWriteTokens)}</td>
            <td class="tabular num" title={`${r.summary.unpricedRequests} unpriced requests excluded`}>{costText(r.summary)}</td>
            <td class="tabular num">{mean(r.summary.ttftSumMs, r.summary.ttftCount)}<div class="muted">n={r.summary.ttftCount.toLocaleString(appLocale())}</div></td>
            <td class="tabular num">{mean(r.summary.latencySumMs, r.summary.latencyCount)}<div class="muted">n={r.summary.latencyCount.toLocaleString(appLocale())}</div></td>
            <td class="tabular num">{tokPerSec(pooledTokPerSec(r.summary.decodeTokens, r.summary.decodeMs, r.summary.decodeCount))}<div class="muted">n={r.summary.decodeCount.toLocaleString(appLocale())}</div></td>
          </tr>}
        </For>
      </tbody>
    </table>
  );
}
