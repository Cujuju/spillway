import ChartLine from 'lucide-solid/icons/chart-line';
import RefreshCw from 'lucide-solid/icons/refresh-cw';
import Settings2 from 'lucide-solid/icons/settings-2';
import { createMemo, createSignal, Index, Match, Show, Switch, type JSX } from 'solid-js';
import { accountState } from '@shared/accountState';
import { RESET_GLYPH } from '@shared/resetTime';
import type { Credential, LimitWindow } from '@shared/types';
import { exhaustedBlocker, isIndependentScopedWindow, type EarlyReset } from '@shared/usageWindows';
import { appLocale } from '@shared/timeFormat';
import type { AccountForecast } from '../lib/forecast';
import { compactDuration, dateTime, quotaPercent, timeAgo } from '../lib/format';
import { bandEmail, bandSlots, windowLineId } from '../lib/providerBands';
import { isExhausted } from '../lib/quotaColor';
import { hasResetCredits } from '../lib/resetGrants';
import { now, proxyStatus, setPage, settings } from '../store';
import { BandWindow, MissingWindow, ResetIn, type WindowReading } from './BandWindow';
import { HoverTip } from './ChartTip';
import type { PoolLine } from './poolModel';
import { ResetCreditButton } from './ResetCreditButton';

const ICON_PX = 13;
const HOUR_MS = 3_600_000;
/** Drain rates read to a tenth of a percent per hour. */
const RATE_DIGITS = 1;
/** Controls inside a row keep their own clicks; the rest of the row picks the account. */
const ROW_CONTROLS = 'button, a, input, select';

export type Notify = (tone: 'info' | 'warn' | 'error', text: string) => void;

/** Pure rate-limited usage lookups still leave cached data intact, so surface them as a warning rather than an error. */
export function refreshFailureNotice(err: unknown): { tone: 'warn' | 'error'; text: string } {
  const text = err instanceof Error ? err.message : String(err);
  return { tone: text.startsWith('Usage lookup rate-limited') ? 'warn' : 'error', text };
}

export interface RowProps {
  credential: Credential;
  selected: boolean;
  /** Absent for accounts with nothing to chart. */
  onSelect?: () => void;
  forecastOf: (key: string) => AccountForecast | null;
  earlyResetOf: (key: string) => EarlyReset | null;
  onLine: (id: string) => void;
  onNotice: Notify;
}

/** Row click handler: ignores clicks on controls and the end of a text selection, so labels stay copyable. */
export function pickRow(select: (() => void) | undefined, e: MouseEvent) {
  if (!select || (e.target instanceof Element && e.target.closest(ROW_CONTROLS)) || getSelection()?.toString()) return;
  select();
}

/** Tooltip rows naming an account: email, routing state, last use. */
export function accountRows(c: Credential, at: number) {
  const used = c.lastUsedAt ? Date.parse(c.lastUsedAt) : 0;
  return [
    ...(c.email ? [{ label: 'Email', value: c.email }] : []),
    ...(accountState(c, at) === 'next-pick' ? [{ label: 'State', value: 'Next pick for new conversations' }] : []),
    ...(used ? [{ label: 'Used', value: timeAgo(at - used) }] : []),
  ];
}

/** Refresh, chart and API-key settings for one account; the band shows them on hover. */
export function RowActions(props: { credential: Credential; selected: boolean; onSelect?: () => void; onNotice: Notify }) {
  const c = () => props.credential;
  const [busy, setBusy] = createSignal(false);
  const chartLabel = () => (c().apiKey ? 'Show API key consumption' : 'Show this account\'s quota history');
  const refresh = async () => {
    setBusy(true);
    try {
      await window.api.usageRefresh(c().id);
    } catch (err) {
      const notice = refreshFailureNotice(err);
      props.onNotice(notice.tone, notice.text);
    } finally {
      setBusy(false);
    }
  };
  return (
    <span class="band-actions" classList={{ busy: busy() }}>
      <Show when={c().canRefresh}>
        <button type="button" class="btn ghost icon-btn" disabled={busy()} onClick={() => void refresh()} title="Refresh quota" aria-label="Refresh quota">
          <RefreshCw size={ICON_PX} class={busy() ? 'spin' : undefined} />
        </button>
      </Show>
      <Show when={props.onSelect}>
        {(select) => (
          <button type="button" class="btn ghost icon-btn" aria-pressed={props.selected} onClick={() => select()()} title={chartLabel()} aria-label={chartLabel()}>
            <ChartLine size={ICON_PX} />
          </button>
        )}
      </Show>
      <Show when={c().apiKey}>
        <button type="button" class="btn ghost icon-btn" onClick={() => setPage('providers')} title="Turn on or off in AI Providers" aria-label="Manage API key">
          <Settings2 size={ICON_PX} />
        </button>
      </Show>
    </span>
  );
}

/** True when an exhausted longer account-wide pool line makes `line` unusable. */
function isPoolLineCapped(line: PoolLine | null, pool: readonly PoolLine[], provider: string): boolean {
  if (!line) return false;
  const scopedKey = line.scoped ? line.id.replace(/^scoped:/, '') : '';
  const blockableScoped = line.scoped && !isIndependentScopedWindow(scopedKey, provider);
  return pool.some((other) => {
    if (other.id === line.id || other.scoped || other.lengthMs === null) return false;
    const left = other.model.summary()?.remaining;
    if (left === undefined || left > 0) return false;
    return !line.scoped ? (line.lengthMs !== null && other.lengthMs > line.lengthMs) : blockableScoped;
  });
}

/**
 * One account on its provider's band: provider and pool (first row only), account, a line per window, then status.
 * Given `pool`, adds the pool lines it lacks.
 */
export function BandRow(props: RowProps & { provider?: JSX.Element; pool?: PoolLine[]; chosenLine: string | null }) {
  const c = () => props.credential;
  const reading = (w: LimitWindow): WindowReading => ({ window: w, cappedBy: exhaustedBlocker(w, c().windows, c().provider), forecast: props.forecastOf(w.key) });
  const lines = createMemo(() => (c().apiKey ? [] : bandSlots(c().windows, props.pool ?? [])));
  const state = () => accountState(c(), now());
  const email = () => bandEmail(c());
  /** Windows the provider reset ahead of schedule; one badge per row. */
  const earlyResets = () => c().windows.flatMap((w) => {
    const early = props.earlyResetOf(w.key);
    return early ? [{ label: w.label, early }] : [];
  });
  /** Limited with no spent window to show it (a cooldown after errors): the status column gives the reset. */
  const limitedUnshown = () => state() === 'limited' && !c().windows.some((w) => isExhausted(w.usedPercent, w.status === 'rejected'));

  return (
    <div
      class="band-row"
      classList={{ pickable: !!props.onSelect, selected: props.selected, 'multi-line': lines().length > 1 }}
      style={{ '--band-lines': Math.max(1, lines().length) }}
      onClick={(e) => pickRow(props.onSelect, e)}
    >
      <div class="band-prov-cell">{props.provider}</div>
      <Show when={props.pool}>
        <Index each={lines()}>{(slot, i) => {
          const capped = () => isPoolLineCapped(slot().pool, props.pool!, c().provider);
          return <span class="band-pool" classList={{ capped: capped() }} style={{ '--line': i + 1 }}><PoolCell line={slot().pool} capped={capped()} /></span>;
        }}</Index>
      </Show>
      <HoverTip title={c().label} rows={accountRows(c(), now())} layout="contents">
        <span class="band-acct">
          <Show when={state() === 'next-pick'}><span class="next-dot" role="img" aria-label="Next pick" /></Show>
          <span class="band-acct-label truncate selectable">{c().label}</span>
          <Show when={email()}>{(e) => <span class="band-email truncate">{e()}</span>}</Show>
        </span>
      </HoverTip>
      <Switch fallback={
        <Index each={lines()}>
          {(slot, i) => (
            <Show when={slot().window} fallback={
              <MissingWindow label={slot().pool!.label()} line={i + 1} chartId={slot().pool!.id} charted={slot().pool!.id === props.chosenLine} onLine={props.onLine} />
            }>
              {(w) => {
                const id = () => windowLineId(w());
                return <BandWindow reading={reading(w())} line={i + 1} chartId={id()} charted={!!id() && id() === props.chosenLine} onLine={props.onLine} />;
              }}
            </Show>
          )}
        </Index>
      }>
        <Match when={c().apiKey}>
          {(key) => (
            <HoverTip title="Requests since proxy start" rows={[{ label: 'Succeeded', value: key().success.toLocaleString(appLocale()) }, { label: 'Failed', value: key().failed.toLocaleString(appLocale()) }]} layout="contents">
              <span class="band-msg">API key · {key().success} succeeded · {key().failed} failed · No quota reported</span>
            </HoverTip>
          )}
        </Match>
        <Match when={lines().length === 0}>
          <span class="band-msg">{c().canRefresh ? 'No limit data yet — refresh to look it up.' : 'No quota reported'}</span>
        </Match>
      </Switch>
      <div class="band-status">
        <Show when={earlyResets().length > 0}>
          <HoverTip title="Provider reset early" rows={earlyResets().flatMap(({ label, early }) => [
            { label, value: dateTime(early.detectedAt) },
            { label: 'Ahead by', value: compactDuration(early.aheadByMs) },
          ])}>
            <span class="badge compact accent">{RESET_GLYPH} Early<span class="wide-only">&nbsp;reset</span></span>
          </HoverTip>
        </Show>
        <Show when={limitedUnshown()}>
          <span class="band-limited">Limited · <ResetIn at={c().cooldownUntil} /></span>
        </Show>
        <Show when={hasResetCredits(c())}>
          <ResetCreditButton
            credential={c()}
            disabled={proxyStatus()?.state !== 'running'}
            showExpiry={false}
            shortLabel
            onDone={(m) => props.onNotice('info', m)}
            onError={(m) => props.onNotice('error', m)}
          />
        </Show>
      </div>
      <RowActions credential={c()} selected={props.selected} onSelect={props.onSelect} onNotice={props.onNotice} />
    </div>
  );
}

/** The provider's pool left and drain rate for one window line; a dash when the pool has no reading for it. */
function PoolCell(props: { line: PoolLine | null; capped?: boolean }) {
  const left = () => (props.capped ? 0 : props.line?.model.summary()?.remaining ?? null);
  const rate = () => props.line?.model.rate() ?? null;
  const rateText = () => `~${rate()!.toFixed(RATE_DIGITS)}%/h`;
  const rows = () => [
    { label: 'Pool left', value: quotaPercent(left()) },
    ...(rate() !== null ? [
      { label: 'Rate', value: rateText() },
      { label: 'Lookback', value: compactDuration(settings().dashboard.drainLookbackHours * HOUR_MS) },
    ] : []),
  ];
  return (
    <Show when={props.line} fallback={<span class="dim">—</span>}>
      {(line) => (
        <HoverTip title={`${line().label()} pool`} rows={rows()}>
          <span class="band-pool-figures">
            <strong>{quotaPercent(left())}</strong> left<Show when={rate() !== null}><span class="dim"> · {rateText()}</span></Show>
          </span>
        </HoverTip>
      )}
    </Show>
  );
}
