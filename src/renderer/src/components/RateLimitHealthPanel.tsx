import '../styles/archive.css';
import '../styles/activityHealth.css';
import { For, Show } from 'solid-js';
import type { AccountHealthRow, ModelHealthRow, RateLimitHealthReport } from '@shared/rateLimitHealth';
import { msDuration, pct, tokPerSec } from '../lib/format';
import { HoverTip, InfoTip, type TipRow } from './ChartTip';
import { ProviderGlyph } from './ui';
import { appLocale } from '@shared/timeFormat';

const HEALTH_INFO_ROWS: TipRow[] = [
  { label: 'Window', value: 'Last 60 minutes vs. prior 7 days' },
  { label: 'Rate limits', value: 'HTTP 429 or explicit rate-limit errors' },
  { label: 'Overloads', value: 'HTTP 529 / 503 or upstream overload errors' },
  { label: 'Slowdowns', value: 'Measured stream speed ≤ 65% of baseline, or first token ≥ 2× slower (+1 s)' },
  { label: 'Speed basis', value: 'Proxy-measured first-to-last output only; legacy estimates never enter a baseline' },
  { label: 'Baseline', value: 'Matches model, account, effort, service tier, and upstream transport' },
  { label: 'Attribution', value: 'Compares accounts with ≥ 2 matched recent samples each' },
];

function statusMeta(row: ModelHealthRow): { label: string; tone: string } {
  if (row.status === 'rate-limited') return { label: 'Rate limited', tone: 'red' };
  if (row.status === 'overloaded') return { label: 'Overloaded', tone: 'amber' };
  if (row.status === 'slowdown') return { label: 'Slowdown', tone: 'amber' };
  if (row.tpsRatio === null && row.ttftRatio === null) return { label: 'Insufficient timing data', tone: '' };
  return { label: 'No slowdown detected', tone: 'green' };
}

function attributionLabel(a: ModelHealthRow['attribution']): string | null {
  if (a === 'account') return 'Account';
  if (a === 'fleet') return 'Sampled accounts';
  return null;
}

function deltaLabel(ratio: number | null): string | null {
  if (ratio === null || !Number.isFinite(ratio)) return null;
  const delta = (ratio - 1) * 100;
  const sign = delta > 0 ? '+' : delta < 0 ? '−' : '';
  return `${sign}${pct(Math.abs(delta), 0)}`;
}

const measuredStreams = (m: ModelHealthRow) => m.recentStreams - m.recentEstimatedStreams - m.recentUnmeasuredStreams;
const coverageTitle = (m: ModelHealthRow) => [
  `${measuredStreams(m)} measured by the proxy`,
  `${m.recentEstimatedStreams} legacy (no output timing; not compared)`,
  `${m.recentUnmeasuredStreams} reported without a usable measurement`,
].join('\n');

function accountTipRows(accounts: AccountHealthRow[], accountName: (authIndex: string | null) => string): TipRow[] {
  return accounts.map((a) => {
    const parts = [tokPerSec(a.tokPerSec)];
    if (a.rateLimited > 0) parts.push(`${a.rateLimited} rate limit${a.rateLimited === 1 ? '' : 's'}`);
    if (a.overloaded > 0) parts.push(`${a.overloaded} overload${a.overloaded === 1 ? '' : 's'}`);
    parts.push(`${a.attempts.toLocaleString(appLocale())} req`);
    return { label: accountName(a.authIndex), value: parts.join(' · ') };
  });
}

/** Live rate-limit, overload, and speed health over the last 60 minutes vs. the prior 7 days. */
export function RateLimitHealthPanel(props: {
  report: RateLimitHealthReport | null | undefined;
  account: (authIndex: string | null) => string;
  /** Hide completely when idle (used above the Requests table). */
  compact?: boolean;
}) {
  const models = () => props.report?.models ?? [];
  const flaggedCount = () => models().filter((m) => m.status !== 'ok').length;

  return (
    <Show when={!props.compact || models().length > 0}>
      <section class="card health-card" classList={{ 'health-alert': flaggedCount() > 0, 'health-compact': !!props.compact }}>
        <div class="panel-head">
          <h3 class="section-label">Live rate limits &amp; speed</h3>
          <span class="muted">Last {props.report?.windowMinutes ?? 60}m vs {props.report?.baselineDays ?? 7}d baseline</span>
          <InfoTip title="Live provider health" rows={HEALTH_INFO_ROWS}
            note="Slowdowns are inferred from completed streams. The baseline uses the recent traffic mix so a change in account or request settings alone does not trigger a slowdown." />
          <Show when={flaggedCount() > 0}>
            <span class="badge amber health-summary-badge">
              {flaggedCount()} {flaggedCount() === 1 ? 'model' : 'models'} flagged
            </span>
          </Show>
        </div>
        <Show when={models().length > 0} fallback={<p class="muted health-empty">No proxy requests in the last {props.report?.windowMinutes ?? 60} minutes.</p>}>
          <div class="table-wrap">
            <table class="table dense">
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Status</th>
                  <th class="num" title="Measured stream throughput over the last 60 minutes vs. prior 7-day baseline">Speed</th>
                  <th class="num" title="Mean time to first token on streamed attempts vs. prior 7-day baseline">First token</th>
                  <th class="num" title="HTTP 429 or explicit rate-limit failures in the last 60 minutes">Rate limits</th>
                  <th class="num" title="HTTP 529 / 503 or upstream overload failures in the last 60 minutes">Overloads</th>
                  <th class="num">Accounts</th>
                </tr>
              </thead>
              <tbody>
                <For each={models()}>
                  {(m) => {
                    const badge = () => statusMeta(m);
                    const scope = () => attributionLabel(m.attribution);
                    const speedDelta = () => deltaLabel(m.tpsRatio);
                    const ttftDelta = () => deltaLabel(m.ttftRatio);
                    return (
                      <tr>
                        <td>
                          <div class="cell-name">
                            <ProviderGlyph provider={m.provider} size="sm" />
                            <span>{m.model || 'Unknown'}</span>
                          </div>
                        </td>
                        <td>
                          <div class="health-badges">
                            <span class={`badge compact ${badge().tone}`}>{badge().label}</span>
                            <Show when={scope()}>{(label) => <span class="badge compact">{label()}</span>}</Show>
                          </div>
                          <Show when={m.reasons.length > 0}>
                            <div class="muted health-reason">{m.reasons.join(' · ')}</div>
                          </Show>
                        </td>
                        <td class="tabular num">
                          {tokPerSec(m.recentTokPerSec)}
                          <Show when={m.baselineTokPerSec !== null}>
                            <div class="muted">
                              vs {tokPerSec(m.baselineTokPerSec)}{speedDelta() ? ` (${speedDelta()})` : ''}
                            </div>
                            <div class="muted">{m.recentDecodeCount.toLocaleString(appLocale())} matched {m.recentDecodeCount === 1 ? 'stream' : 'streams'}</div>
                          </Show>
                          <Show when={m.recentStreams > 0}>
                            <div class="muted" title={coverageTitle(m)}>{measuredStreams(m).toLocaleString(appLocale())}/{m.recentStreams.toLocaleString(appLocale())} measured</div>
                          </Show>
                        </td>
                        <td class="tabular num">
                          {msDuration(m.recentTtftMs)}
                          <Show when={m.baselineTtftMs !== null}>
                            <div class="muted">
                              vs {msDuration(m.baselineTtftMs)}{ttftDelta() ? ` (${ttftDelta()})` : ''}
                            </div>
                          </Show>
                        </td>
                        <td class="tabular num" classList={{ 'danger-text': m.rateLimited > 0 }}>
                          {m.rateLimited.toLocaleString(appLocale())}
                        </td>
                        <td class="tabular num" classList={{ 'warn-text': m.overloaded > 0 }}>
                          {m.overloaded.toLocaleString(appLocale())}
                        </td>
                        <td class="tabular num">
                          <HoverTip title={`${m.model || 'Model'} accounts (last 60m) · speed across all recent streams`} rows={accountTipRows(m.accounts, props.account)}>
                            <span class="health-accounts">{m.accounts.length.toLocaleString(appLocale())}</span>
                          </HoverTip>
                        </td>
                      </tr>
                    );
                  }}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </section>
    </Show>
  );
}
