import { ChartLine, RefreshCw, Settings2 } from '@/lib/icons';
import { createSignal, For, Show } from 'solid-js';
import { accountState } from '@shared/accountState';
import type { Credential } from '@shared/types';
import { exhaustedBlocker, type EarlyReset } from '@shared/usageWindows';
import type { AccountForecast } from '../lib/forecast';
import { dateTime, timeAgo } from '../lib/format';
import { isExhausted } from '../lib/quotaColor';
import { now, proxyStatus, setPage } from '../store';
import { LimitBar } from './LimitBar';
import { HoverTip } from './ChartTip';
import { ResetCreditButton } from './ResetCreditButton';
import { hasResetCredits } from '../lib/resetGrants';
import { ProviderGlyph, ResetTime } from './ui';
import { appLocale } from '@shared/timeFormat';

const ICON_PX = 13;

/** Controls inside the row keep their own clicks; the rest of the row picks the account. */
const ROW_CONTROLS = 'button, a, input, select';

/** One account in Theo's list: name, refresh and state, then limit bars. `forecastOf` gives a window's pool forecast; `onNotice` reports reset-credit outcomes. */
export function AccountRow(props: {
  credential: Credential;
  selected?: boolean;
  onSelect?: () => void;
  forecastOf?: (key: string) => AccountForecast | null;
  earlyResetOf?: (key: string) => EarlyReset | null;
  onNotice?: (tone: 'info' | 'error', text: string) => void;
}) {
  const c = () => props.credential;
  const chartLabel = () => c().apiKey ? 'Show API key consumption' : 'Show this account\'s quota history';
  /** The email line is hidden when it repeats the label. */
  const shownEmail = () => (c().email && c().email !== c().label ? c().email : null);
  const [busy, setBusy] = createSignal(false);
  const state = () => accountState(c(), now());
  /** Windows the provider reset ahead of schedule, with when the reset was seen. */
  const earlyResets = () => c().windows.flatMap((w) => {
    const early = props.earlyResetOf?.(w.key);
    return early ? [{ label: w.label, early }] : [];
  });
  /** Limited with no spent window to show it (e.g. a cooldown after errors): the reset goes in the meta lines. */
  const limitedUnshown = () => state() === 'limited' && !c().windows.some((w) => isExhausted(w.usedPercent, w.status === 'rejected'));
  /** The proxy may not report last use; the line is hidden then. */
  const lastUsed = () => {
    const at = c().lastUsedAt ? Date.parse(c().lastUsedAt!) : 0;
    return at ? `Used ${timeAgo(now() - at)}` : null;
  };
  const refresh = async () => {
    setBusy(true);
    try {
      await window.api.usageRefresh(c().id);
    } catch (err) {
      props.onNotice?.('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Ignores clicks on controls and the end of a text selection, so the label stays copyable.
  const pick = (e: MouseEvent) => {
    if (!props.onSelect || (e.target instanceof Element && e.target.closest(ROW_CONTROLS)) || getSelection()?.toString()) return;
    props.onSelect();
  };

  return (
    <div class="account-row" classList={{ pickable: !!props.onSelect, selected: props.selected }} onClick={pick}>
      <div class="shrink">
        <div class="account-name">
          <ProviderGlyph provider={c().provider} />
          <span class="truncate selectable" title={c().label}>{c().label}</span>
          <Show when={c().apiKey}>
            <span class="badge">API key</span>
          </Show>
          <Show when={state() === 'next-pick'}>
            <span class="badge green" title="Picked for new conversations">Next pick</span>
          </Show>
          <Show when={earlyResets().length > 0}>
            <HoverTip title="Early reset" rows={earlyResets().map(({ label, early }) => ({ label, value: dateTime(early.detectedAt) }))}>
              <span class="badge accent">Early reset</span>
            </HoverTip>
          </Show>
          <Show when={c().canRefresh}>
            <button class="btn ghost icon-btn" disabled={busy()} onClick={() => void refresh()} title="Refresh quota" aria-label="Refresh quota">
              <RefreshCw size={ICON_PX} class={busy() ? 'spin' : undefined} />
            </button>
          </Show>
          <Show when={props.onSelect}>
            {(select) => (
              <button class="btn ghost icon-btn" aria-pressed={props.selected === true} onClick={() => select()()} title={chartLabel()} aria-label={chartLabel()}>
                <ChartLine size={ICON_PX} />
              </button>
            )}
          </Show>
          <Show when={c().apiKey}>
            <button class="btn ghost icon-btn" onClick={() => setPage('providers')} title="Turn on or off in AI Providers" aria-label="Manage API key">
              <Settings2 size={ICON_PX} />
            </button>
          </Show>
        </div>
        <div class="account-meta">
          <Show when={c().apiKey}>
            {(key) => <HoverTip title="Requests since proxy start" rows={[{ label: 'Succeeded', value: key().success.toLocaleString(appLocale()) }, { label: 'Failed', value: key().failed.toLocaleString(appLocale()) }]}><div>{key().success} succeeded · {key().failed} failed</div></HoverTip>}
          </Show>
          <Show when={shownEmail() || hasResetCredits(c())}>
            <div class="account-meta-line">
              <Show when={shownEmail()}>{(email) => <span class="truncate">{email()}</span>}</Show>
              <Show when={hasResetCredits(c())}>
                <ResetCreditButton
                  credential={c()}
                  disabled={proxyStatus()?.state !== 'running'}
                  showExpiry={false}
                  shortLabel
                  onDone={(m) => props.onNotice?.('info', m)}
                  onError={(m) => props.onNotice?.('error', m)}
                />
              </Show>
            </div>
          </Show>
          <Show when={limitedUnshown()}>
            <div class="back">Limited · <ResetTime at={c().cooldownUntil!} now={now()} /></div>
          </Show>
          <Show when={lastUsed()}>
            <div>{lastUsed()}</div>
          </Show>
        </div>
      </div>
      <div class="limits">
        <For each={c().windows} fallback={<span class="muted">{c().canRefresh ? 'No limit data yet — refresh to look it up.' : 'No quota reported'}</span>}>
          {(w) => <LimitBar window={w} cappedBy={exhaustedBlocker(w, c().windows)} earlyReset={props.earlyResetOf?.(w.key) ?? null} forecast={props.forecastOf?.(w.key) ?? null} />}
        </For>
      </div>
    </div>
  );
}
