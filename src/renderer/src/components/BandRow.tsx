import ChartLine from 'lucide-solid/icons/chart-line';
import RefreshCw from 'lucide-solid/icons/refresh-cw';
import Settings2 from 'lucide-solid/icons/settings-2';
import { createMemo, createSignal, For, Match, Show, Switch, type JSX } from 'solid-js';
import { accountState } from '@shared/accountState';
import { RESET_GLYPH } from '@shared/resetTime';
import type { Credential, LimitWindow } from '@shared/types';
import { exhaustedBlocker, type EarlyReset } from '@shared/usageWindows';
import { appLocale } from '@shared/timeFormat';
import type { AccountForecast } from '../lib/forecast';
import { compactDuration, dateTime, timeAgo } from '../lib/format';
import { bandEmail, bandWindows, depletedUntil, extraLineId, isDepleted, scopeName, shortWindowLabel, type BandSlot } from '../lib/providerBands';
import { isExhausted } from '../lib/quotaColor';
import { hasResetCredits } from '../lib/resetGrants';
import { now, proxyStatus, setPage } from '../store';
import { BandWindow, InlineWindow, ResetIn, type WindowReading } from './BandWindow';
import { HoverTip } from './ChartTip';
import { ResetCreditButton } from './ResetCreditButton';

const ICON_PX = 13;
/** Controls inside a row keep their own clicks; the rest of the row picks the account. */
const ROW_CONTROLS = 'button, a, input, select';

export type Notify = (tone: 'info' | 'error', text: string) => void;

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
      props.onNotice('error', err instanceof Error ? err.message : String(err));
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

/** One account on its provider's band: provider (first row only), account, two window columns, then scoped windows and status. */
export function BandRow(props: RowProps & { provider?: JSX.Element; heads: [string | null, string | null]; shortMs: number | null }) {
  const c = () => props.credential;
  const reading = (w: LimitWindow): WindowReading => ({ window: w, cappedBy: exhaustedBlocker(w, c().windows), forecast: props.forecastOf(w.key) });
  const split = createMemo(() => bandWindows(c().windows, props.shortMs));
  /** Windows shown in columns, each with its slot and stacked line (the first shown window takes line 1). */
  const slots = createMemo(() => split().slots.flatMap((w, i) => (w ? [{ w, slot: i as BandSlot }] : [])).map((s, i) => ({ ...s, line: (i + 1) as 1 | 2 })));
  const state = () => accountState(c(), now());
  const depleted = () => isDepleted(c());
  const email = () => bandEmail(c());
  const credits = () => hasResetCredits(c());
  /** Windows the provider reset ahead of schedule; one badge per row. */
  const earlyResets = () => c().windows.flatMap((w) => {
    const early = props.earlyResetOf(w.key);
    return early ? [{ label: w.label, early }] : [];
  });
  /** Limited with no spent window to show it (a cooldown after errors): the status column gives the reset. */
  const limitedUnshown = () => state() === 'limited' && !c().windows.some((w) => isExhausted(w.usedPercent, w.status === 'rejected'));
  const spentLabels = () => c().windows.filter((w) => !w.scoped).map((w) => shortWindowLabel(w.label)).join(' & ');
  const until = () => depletedUntil(c());
  const credit = () => (
    <ResetCreditButton
      credential={c()}
      disabled={proxyStatus()?.state !== 'running'}
      showExpiry={false}
      shortLabel
      onDone={(m) => props.onNotice('info', m)}
      onError={(m) => props.onNotice('error', m)}
    />
  );

  return (
    <div
      class="band-row"
      classList={{ pickable: !!props.onSelect, selected: props.selected, depleted: depleted(), 'two-lines': !depleted() && slots().length > 1 }}
      onClick={(e) => pickRow(props.onSelect, e)}
    >
      <div class="band-prov-cell">{props.provider}</div>
      <HoverTip title={c().label} rows={accountRows(c(), now())} layout="contents">
        <span class="band-acct">
          <Show when={state() === 'next-pick'}><span class="next-dot" role="img" aria-label="Next pick" /></Show>
          <span class="band-acct-label truncate selectable">{c().label}</span>
          <Show when={email()}>{(e) => <span class="band-email truncate">{e()}</span>}</Show>
        </span>
      </HoverTip>
      <Switch fallback={
        <For each={slots()}>
          {(s) => <BandWindow reading={reading(s.w)} slot={s.slot} line={s.line} headLabel={props.heads[s.slot]} />}
        </For>
      }>
        <Match when={c().apiKey}>
          {(key) => (
            <HoverTip title="Requests since proxy start" rows={[{ label: 'Succeeded', value: key().success.toLocaleString(appLocale()) }, { label: 'Failed', value: key().failed.toLocaleString(appLocale()) }]} layout="contents">
              <span class="band-msg">API key · {key().success} succeeded · {key().failed} failed · No quota reported</span>
            </HoverTip>
          )}
        </Match>
        <Match when={c().windows.length === 0}>
          <span class="band-msg">{c().canRefresh ? 'No limit data yet — refresh to look it up.' : 'No quota reported'}</span>
        </Match>
        <Match when={slots().length === 0}>
          <span class="band-msg">Per-model limits only</span>
        </Match>
        <Match when={depleted()}>
          <span class="band-msg spent"><strong>0%</strong> depleted ({spentLabels()})</span>
          <span class="band-depleted-reset">
            <Show when={until()} fallback={<span class="dim">No reset pending</span>}>
              {(at) => <ResetIn at={at()} />}
            </Show>
          </span>
          <span class="band-depleted-end"><Show when={credits()}>{credit()}</Show></span>
        </Match>
      </Switch>
      <div class="band-status">
        <For each={split().extra}>
          {(w) => {
            const line = () => extraLineId(w);
            const name = () => (w.scoped ? scopeName(w.label) : w.label);
            return (
              <Show when={line()} fallback={<InlineWindow reading={reading(w)} name={name()} />}>
                {(id) => (
                  <button type="button" class="inline-window-btn" aria-label={`Chart the ${w.label} window`} onClick={() => props.onLine(id())}>
                    <InlineWindow reading={reading(w)} name={name()} />
                  </button>
                )}
              </Show>
            );
          }}
        </For>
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
        <Show when={credits() && !depleted()}>{credit()}</Show>
        <Show when={depleted() && split().extra.length === 0 && earlyResets().length === 0}>
          <span class="dim">Depleted</span>
        </Show>
      </div>
      <RowActions credential={c()} selected={props.selected} onSelect={props.onSelect} onNotice={props.onNotice} />
    </div>
  );
}
