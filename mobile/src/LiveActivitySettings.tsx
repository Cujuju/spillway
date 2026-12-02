import { createMemo, createSignal, For, Show } from 'solid-js';
import { quotaActivityContent, quotaRowID, quotaWindowID, type QuotaActivityContent } from '@shared/mobileQuotaActivity';
import type { MobileSnapshot } from '@shared/mobileCompanion';
import { Activity, Check, ChevronLeft, ChevronRight } from '@/lib/icons';
import { desktop } from './desktop';
import { ActivityMark, LiveActivityPreview, Percent, providerTitle, SolidBar } from './LiveActivityPreview';

type Status = Awaited<ReturnType<typeof desktop.activityStatus>>;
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
  async function apply(hidden: string[], content?: QuotaActivityContent) {
    if (busy()) return false;
    revision++;
    setBusy(true);
    setError('');
    try {
      if (content) await desktop.setActivity(hidden, content);
      else await desktop.endActivity();
      setStatus({ active: !!content, hidden });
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
    <section class="settings-group" aria-labelledby="settings-display">
      <h2 id="settings-display" class="section-label">Display</h2>
      <div class="card settings-rows">
        <button type="button" class="settings-row" onClick={props.onOpen}>
          <span class="settings-icon" aria-hidden="true"><Activity size={18} /></span>
          <span class="settings-row-label">Live Activity</span>
          <span class="settings-row-value">{status().active ? 'Active' : 'Off'}</span>
          <ChevronRight size={16} class="settings-chevron" />
        </button>
      </div>
    </section>
  )}</Show>;
}

export function LiveActivityScreen(props: {
  snapshot: MobileSnapshot; status: Status; activity: ReturnType<typeof createLiveActivity>; onBack: () => void;
}) {
  const [draft, setDraft] = createSignal<string[]>();
  const hidden = () => draft() ?? props.status.hidden;
  const dirty = () => hidden().length !== props.status.hidden.length || hidden().some((id) => !props.status.hidden.includes(id));
  const rows = () => props.snapshot.providerQuotaPools ?? [];
  const content = createMemo(() => quotaActivityContent(props.snapshot, hidden()));
  const count = () => content().providers.reduce((n, row) => n + row.readings.length, 0);
  const total = () => rows().reduce((n, row) => n + row.columns.length, 0);
  const accounts = (provider: string) => props.snapshot.accounts.filter((account) => account.provider === provider).length;
  const busy = () => props.activity.busy();
  const save = async () => { if (await props.activity.apply(hidden(), content())) setDraft(undefined); };
  const end = () => void props.activity.apply(props.status.hidden);
  return <>
    <header class="live-nav"><button onClick={props.onBack}><ChevronLeft size={15} />Settings</button><h1>Live Activity</h1></header>
    <LiveActivityPreview content={content()} />
    <div class="live-section live-line"><h2>Quota bars</h2><span>{count()} of {total()} shown</span></div>
    <section class="card live-picker" aria-label="Quota bars"><For each={rows()}>{(row) => <div class="live-group">
      <div class="live-line"><strong class="live-provider"><ActivityMark provider={row.provider} />{providerTitle(row.provider, row.label)}</strong>
        <small>{accounts(row.provider)} {accounts(row.provider) === 1 ? 'account' : 'accounts'}</small></div>
      <div class="live-tiles" classList={{ single: row.columns.length === 1 }}><For each={row.columns}>{(column) => {
        const id = quotaWindowID(quotaRowID(row), column.label);
        const shown = () => !hidden().includes(id);
        const left = () => column.pool?.remaining ?? null;
        return <button class="live-tile" aria-label={`${providerTitle(row.provider, row.label)} ${column.label}, ${quotaLabel(left())}`}
          aria-pressed={shown()} disabled={busy()} onClick={() => setDraft(shown() ? [...hidden(), id] : hidden().filter((key) => key !== id))}>
          <span class="live-line">{column.label}<span class="live-check"><Check size={10} strokeWidth={3} /></span></span>
          <span class="live-line"><Percent left={left()} muted={!shown()} /><Show when={left() !== null}><small>left</small></Show></span><SolidBar left={left()} />
        </button>;
      }}</For></div>
    </div>}</For></section>
    <footer class="live-actions"><Show when={!props.status.active || dirty()} fallback={
      <div class="live-synced live-line">Active on Lock Screen<button disabled={busy()} onClick={end}>End</button></div>}>
      <button class="button primary" disabled={!count() || busy()} onClick={() => void save()}>{props.status.active ? 'Save changes' : 'Start Live Activity'}</button>
      <Show when={props.status.active}><div class="live-actions-row"><button class="button" disabled={busy()} onClick={() => setDraft(undefined)}>Discard</button>
        <button class="live-end" disabled={busy()} onClick={end}>End Live Activity</button></div></Show>
    </Show></footer>
    <Show when={props.activity.error()}>{(error) => <p role="alert" class="notice">{error()}</p>}</Show>
    <p class="live-note">5h bars span one-third width and weekly bars span two-thirds. Tap any window to preview changes before saving.</p>
  </>;
}
