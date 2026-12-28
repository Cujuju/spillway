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
import Activity from 'lucide-solid/icons/activity';
import Check from 'lucide-solid/icons/check';
import ChevronLeft from 'lucide-solid/icons/chevron-left';
import ChevronRight from 'lucide-solid/icons/chevron-right';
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
  let pending: { hidden: string[]; style: QuotaActivityStyle; content: QuotaActivityContent } | null = null;
  let flushing = false;

  async function flush() {
    if (flushing || busy()) return;
    flushing = true;
    try {
      while (pending && !busy()) {
        const next = pending;
        pending = null;
        try {
          await desktop.setActivityPreferences(next.hidden, next.style, next.content, !!status()?.active);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      }
    } finally {
      flushing = false;
      if (pending && !busy()) void flush();
    }
  }

  async function refresh() {
    if (busy() || flushing || pending) return;
    const request = ++revision;
    const value = await desktop.activityStatus().catch(() => undefined);
    if (request === revision && value) setStatus(value);
  }

  function update(hidden: string[], style: QuotaActivityStyle, content: QuotaActivityContent) {
    revision++;
    setError('');
    setStatus((current) => current ? { ...current, hidden, style } : { active: false, hidden, style });
    pending = { hidden, style, content };
    void flush();
  }

  async function toggleActive(content?: QuotaActivityContent) {
    const current = status();
    if (!current || busy()) return false;
    revision++;
    setBusy(true);
    setError('');
    try {
      if (content) await desktop.setActivity(current.hidden, content, current.style);
      else await desktop.endActivity();
      setStatus((latest) => latest ? { ...latest, active: !!content } : { active: !!content, hidden: current.hidden, style: current.style });
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setBusy(false);
      if (pending) void flush();
    }
  }

  return { status, busy, error, refresh, update, toggleActive };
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
  const hidden = () => props.status.hidden;
  const style = () => props.status.style;
  const bands = () => style() === 'bands';
  const rows = createMemo(() => orderProviderQuotaPools(props.snapshot.providerQuotaPools ?? [], props.providerOrder));
  const content = createMemo(() => quotaActivityContent(props.snapshot, hidden(), props.providerOrder, style()));
  const count = () => content().providers.reduce((n, row) => n + row.readings.length, 0);
  const total = () => rows().reduce((n, row) => n + row.columns.length, 0);
  const accounts = (provider: string) => props.snapshot.accounts.filter((account) => account.provider === provider).length;
  const busy = () => props.activity.busy();

  const applyChange = (nextHidden: string[], nextStyle: QuotaActivityStyle) => {
    const nextContent = quotaActivityContent(props.snapshot, nextHidden, props.providerOrder, nextStyle);
    props.activity.update(nextHidden, nextStyle, nextContent);
  };
  const setStyle = (next: QuotaActivityStyle) => {
    if (next !== style()) applyChange(hidden(), next);
  };
  const toggleWindow = (id: string, shown: boolean) => {
    const nextHidden = shown ? [...hidden(), id] : hidden().filter((key) => key !== id);
    applyChange(nextHidden, style());
  };
  const start = () => void props.activity.toggleActive(content());
  const end = () => void props.activity.toggleActive();

  return <>
    <header class="live-nav"><button type="button" onClick={props.onBack}><ChevronLeft size={18} />Settings</button><h1>Live Activity</h1></header>
    <section class="settings-group" aria-labelledby="live-style">
      <h2 id="live-style" class="section-label">Style</h2>
      <div class="card settings-rows">
        <div class="settings-control-row">
          <span class="settings-row-label">Live Activity</span>
          <div class="live-style-switch" role="group" aria-label="Live Activity style">
            <button type="button" aria-pressed={!bands()} onClick={() => setStyle('bars')}>Bars</button>
            <button type="button" aria-pressed={bands()} onClick={() => setStyle('bands')}>Bands</button>
          </div>
        </div>
      </div>
    </section>
    <LiveActivityPreview content={content()} />
    <div class="live-section live-line"><h2>Quota bars</h2><span>{count()} of {total()} shown</span></div>
    <section class="card live-picker" aria-label="Quota bars">
      <Show when={bands()} fallback={
        <For each={rows()}>{(row) => <div class="live-group">
          <div class="live-line"><strong class="live-provider"><ActivityMark provider={row.provider} />{providerTitle(row.provider, row.label)}</strong>
            <small>{accounts(row.provider)} {accounts(row.provider) === 1 ? 'account' : 'accounts'}</small></div>
          <div class="live-tiles" classList={{ single: row.columns.length === 1 }}><For each={row.columns}>{(column) => {
            const id = quotaWindowID(quotaRowID(row), column.label);
            const shown = () => !hidden().includes(id);
            const capped = () => !!column.capped;
            const left = () => (capped() ? 0 : column.pool?.remaining ?? null);
            return <button type="button" class="live-tile" classList={{ capped: capped() }} aria-label={`${providerTitle(row.provider, row.label)} ${column.label}, ${quotaLabel(left())}`}
              aria-pressed={shown()} onClick={() => toggleWindow(id, shown())}>
              <span class="live-line">{column.label}<span class="live-check"><Check size={10} strokeWidth={3} /></span></span>
              <span class="live-line"><Percent left={left()} muted={!shown()} capped={capped()} /><Show when={left() !== null}><small>left</small></Show></span><SolidBar left={left()} capped={capped()} />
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
                const capped = () => !!column.capped;
                const left = () => (capped() ? 0 : column.pool?.remaining ?? null);
                const width = () => (capped() || left() === null ? 0 : Math.min(FULL, Math.max(left()!, left()! > 0 ? 4 : 0)));
                const color = () => quotaColor(FULL - (left() ?? 0), false);
                return (
                  <button type="button" class="live-band-btn" classList={{ capped: capped() }} aria-label={`${providerTitle(row.provider, row.label)} ${column.label}, ${quotaLabel(left())}`}
                    aria-pressed={shown()} onClick={() => toggleWindow(id, shown())}>
                    <Show when={shown() && width() > 0}><div class="meter-wash" aria-hidden="true" style={{ width: `${width()}%`, background: color() }} /></Show>
                    <span class="live-check"><Check size={9} strokeWidth={3} /></span>
                    <span class="live-band-lbl">{column.label}</span>
                    <Percent left={left()} muted={!shown()} capped={capped()} />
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
    <footer class="live-actions">
      <Show when={props.status.active} fallback={
        <button type="button" class="button primary" disabled={!count() || busy()} onClick={start}>Start Live Activity</button>
      }>
        <div class="live-synced live-line">Active on Lock Screen<button type="button" disabled={busy()} onClick={end}>End</button></div>
      </Show>
    </footer>
    <Show when={props.activity.error()}>{(error) => <p role="alert" class="notice">{error()}</p>}</Show>
    <p class="live-note">Single-window rows span the full width. Changes apply immediately.</p>
  </>;
}
