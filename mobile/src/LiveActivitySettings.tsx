import { createMemo, createSignal, For, Show } from 'solid-js';
import {
  orderProviderQuotaPools,
  quotaActivityContent,
  quotaRowID,
  quotaWindowID,
  type QuotaActivityContent,
  type QuotaActivityStyle,
} from '@shared/mobileQuotaActivity';
import type { MobileSnapshot } from '@shared/mobileCompanion';
import { providerLabel } from '@shared/trayValues';
import { Activity, Check, ChevronLeft, ChevronRight } from '@/lib/icons';
import { quotaColor } from '@/lib/quotaColor';
import { desktop } from './desktop';
import { ActivityMark, LiveActivityPreview, Percent, providerTitle, SolidBar } from './LiveActivityPreview';

type Status = Awaited<ReturnType<typeof desktop.activityStatus>>;
const FULL = 100;
const quotaLabel = (left: number | null) => left === null ? 'unavailable' : Math.round(left) + '% left';

export function createLiveActivity() {
  const [status, setStatus] = createSignal<Status>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  let revision = 0;
  async function refresh() {
    if (busy()) return;
    const request = ++revision;
    const value = await desktop.activityStatus().catch(() => undefined);
    if (request === revision && value) setStatus(value);
  }
  async function apply(hidden: string[], style: QuotaActivityStyle, content?: QuotaActivityContent) {
    if (busy()) return false;
    revision++;
    setBusy(true);
    setError('');
    try {
      if (content) await desktop.setActivity(hidden, content, style);
      else await desktop.endActivity();
      setStatus({ active: !!content, hidden, style });
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally { setBusy(false); }
  }
  return { status, busy, error, refresh, apply };
}

export function LiveActivityEntry(props: { status?: Status; onOpen: () => void }) {
  return <Show when={props.status}>{(status) => (
    <button type="button" class="settings-row" onClick={props.onOpen}>
      <span class="settings-icon" aria-hidden="true"><Activity size={18} /></span>
      <span class="settings-row-label">Live Activity</span>
      <span class="settings-row-value">{status().active ? 'Active' : 'Off'}</span>
      <ChevronRight size={16} class="settings-chevron" />
    </button>
  )}</Show>;
}

export function LiveActivityScreen(props: {
  snapshot: MobileSnapshot;
  status: Status;
  providerOrder: readonly string[];
  activity: ReturnType<typeof createLiveActivity>;
  onBack: () => void;
}) {
  const [draft, setDraft] = createSignal<string[]>();
  const [draftStyle, setDraftStyle] = createSignal<QuotaActivityStyle>();
  const hidden = () => draft() ?? props.status.hidden;
  const style = () => draftStyle() ?? props.status.style;
  const bands = () => style() === 'bands';
  const hiddenChanged = () => hidden().length !== props.status.hidden.length || hidden().some((id) => !props.status.hidden.includes(id));
  const dirty = () => hiddenChanged() || style() !== props.status.style;
  const rows = createMemo(() => orderProviderQuotaPools(props.snapshot.providerQuotaPools ?? [], props.providerOrder));
  const content = createMemo(() => quotaActivityContent(props.snapshot, hidden(), props.providerOrder, style()));
  const count = () => content().providers.reduce((n, row) => n + row.readings.length, 0);
  const total = () => rows().reduce((n, row) => n + row.columns.length, 0);
  const accounts = (provider: string) => props.snapshot.accounts.filter((account) => account.provider === provider).length;
  const busy = () => props.activity.busy();
  const toggleWindow = (id: string, shown: boolean) => setDraft(shown ? [...hidden(), id] : hidden().filter((key) => key !== id));
  const discard = () => { setDraft(undefined); setDraftStyle(undefined); };
  const save = async () => { if (await props.activity.apply(hidden(), style(), content())) discard(); };
  const end = () => void props.activity.apply(props.status.hidden, props.status.style);

  return <>
    <header class="live-nav"><button type="button" onClick={props.onBack}><ChevronLeft size={15} />Settings</button><h1>Live Activity</h1></header>
    <LiveActivityPreview content={content()} />
    <div class="live-style-row live-line">
      <h2>Style</h2>
      <div class="live-style-switch" role="group" aria-label="Live Activity style">
        <button type="button" aria-pressed={!bands()} disabled={busy()} onClick={() => setDraftStyle('bars')}>Bars</button>
        <button type="button" aria-pressed={bands()} disabled={busy()} onClick={() => setDraftStyle('bands')}>Bands</button>
      </div>
    </div>
    <div class="live-section live-line"><h2>Quota bars</h2><span>{count()} of {total()} shown</span></div>
    <section class="card live-picker" aria-label="Quota bars">
      <Show when={bands()} fallback={
        <For each={rows()}>{(row) => <div class="live-group">
          <div class="live-line"><strong class="live-provider"><ActivityMark provider={row.provider} />{providerTitle(row.provider, row.label)}</strong>
            <small>{accounts(row.provider)} {accounts(row.provider) === 1 ? 'account' : 'accounts'}</small></div>
          <div class="live-tiles" classList={{ single: row.columns.length === 1 }}><For each={row.columns}>{(column) => {
            const id = quotaWindowID(quotaRowID(row), column.label);
            const shown = () => !hidden().includes(id);
            const left = () => column.pool?.remaining ?? null;
            return <button type="button" class="live-tile" aria-label={`${providerTitle(row.provider, row.label)} ${column.label}, ${quotaLabel(left())}`}
              aria-pressed={shown()} disabled={busy()} onClick={() => toggleWindow(id, shown())}>
              <span class="live-line">{column.label}<span class="live-check"><Check size={10} strokeWidth={3} /></span></span>
              <span class="live-line"><Percent left={left()} muted={!shown()} /><Show when={left() !== null}><small>left</small></Show></span><SolidBar left={left()} />
            </button>;
          }}</For></div>
        </div>}</For>
      }>
        <For each={rows()}>{(row) => (
          <div class="live-band-row">
            <strong class="live-provider live-band-name"><ActivityMark provider={row.provider} /><span>{row.label ?? providerLabel(row.provider)}</span></strong>
            <div class="live-band-cols" classList={{ single: row.columns.length === 1 }}>
              <For each={row.columns}>{(column) => {
                const id = quotaWindowID(quotaRowID(row), column.label);
                const shown = () => !hidden().includes(id);
                const left = () => column.pool?.remaining ?? null;
                const width = () => left() === null ? 0 : Math.min(FULL, Math.max(left()!, left()! > 0 ? 4 : 0));
                const color = () => quotaColor(FULL - (left() ?? 0), false);
                return (
                  <button type="button" class="live-band-btn" aria-label={`${providerTitle(row.provider, row.label)} ${column.label}, ${quotaLabel(left())}`}
                    aria-pressed={shown()} disabled={busy()} onClick={() => toggleWindow(id, shown())}>
                    <Show when={shown() && width() > 0}><div class="meter-wash" aria-hidden="true" style={{ width: `${width()}%`, background: color() }} /></Show>
                    <span class="live-check"><Check size={9} strokeWidth={3} /></span>
                    <span class="live-band-lbl">{column.label}</span>
                    <Percent left={left()} muted={!shown()} />
                    <div class="meter-bar-bg" aria-hidden="true">
                      <Show when={shown() && width() > 0}><div class="meter-bar" style={{ width: `${width()}%`, background: color() }} /></Show>
                    </div>
                  </button>
                );
              }}</For>
            </div>
          </div>
        )}</For>
      </Show>
    </section>
    <footer class="live-actions"><Show when={!props.status.active || dirty()} fallback={
      <div class="live-synced live-line">Active on Lock Screen<button type="button" disabled={busy()} onClick={end}>End</button></div>}>
      <button type="button" class="button primary" disabled={!count() || busy()} onClick={() => void save()}>{props.status.active ? 'Save changes' : 'Start Live Activity'}</button>
      <Show when={props.status.active}><div class="live-actions-row"><button type="button" class="button" disabled={busy()} onClick={discard}>Discard</button>
        <button type="button" class="live-end" disabled={busy()} onClick={end}>End Live Activity</button></div></Show>
    </Show></footer>
    <Show when={props.activity.error()}>{(error) => <p role="alert" class="notice">{error()}</p>}</Show>
    <p class="live-note">Single-window rows span the full width. Switch between Bars and Bands, or tap any window to preview changes before saving.</p>
  </>;
}
