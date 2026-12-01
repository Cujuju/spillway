import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import { render } from 'solid-js/web';
import { MOBILE_DEFAULT_RANGE, MOBILE_RANGES, type MobileRange, type MobileSnapshot } from '@shared/mobileCompanion';
import { resolveTheme } from '@shared/themes';
import { paintTheme } from '@/lib/theme';
import { Connection } from './Connection';
import { Dashboard } from './Dashboard';
import { LiveActivitySettings } from './LiveActivitySettings';
import { Overview } from './Overview';
import { desktop, type MobileDesktop, type MobileDesktops, type MobilePendingPairing, type MobileTab } from './desktop';
import '@/styles/tokens.css';
import './mobile.css';

const REFRESH_MS = 30_000;
const RANGE_LABEL: Record<MobileRange, string> = { '24h': '24 hours', '7d': '7 days', '30d': '30 days', '90d': '90 days' };
function App() {
  const [tab, select] = createSignal<MobileTab>('dashboard');
  const [list, setList] = createSignal<MobileDesktops>();
  const paired = () => (list()?.desktops.length ?? 0) > 0;
  const [snapshot, setSnapshot] = createSignal<MobileSnapshot>();
  const [range, setRange] = createSignal<MobileRange>(MOBILE_DEFAULT_RANGE);
  const [loadedRange, setLoadedRange] = createSignal<MobileRange>();
  const [loading, setLoading] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [failure, setFailure] = createSignal('');
  const [connectionError, setConnectionError] = createSignal('');
  const [editing, setEditing] = createSignal(false);
  const [canScan, setCanScan] = createSignal(false);
  const [pendingLink, setPendingLink] = createSignal<MobilePendingPairing | null>(null);
  const colorScheme = matchMedia('(prefers-color-scheme: dark)');
  const [dark, setDark] = createSignal(colorScheme.matches);
  const visibleSnapshot = () => tab() === 'dashboard' || loadedRange() === range() ? snapshot() : undefined;
  const theme = createMemo(() => resolveTheme(snapshot()?.theme ?? 'tonal', dark()));
  let generation = 0;

  createEffect(() => {
    paintTheme(document.documentElement, theme());
  });
  createEffect(() => {
    void desktop.chrome({
      scheme: snapshot()?.theme === 'system' ? 'system' : theme().scheme,
      accent: theme().palette.accentLight,
      background: theme().palette.background,
      tab: tab(),
      editing: editing() ? 'true' : 'false',
      refresh: paired() && tab() !== 'connection' ? loading() ? 'busy' : 'ready' : 'hidden',
    }).catch(() => undefined);
  });

  async function loadDesktops(): Promise<MobileDesktops | undefined> {
    try {
      const value = await desktop.desktops();
      setList(value);
      if (value.startPairing) open('connection');
      return value;
    } catch (error) {
      setConnectionError(error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }

  async function refresh(): Promise<void> {
    if (!paired()) return;
    const id = ++generation;
    const selected = range();
    setLoading(true);
    try {
      const data = await desktop.snapshot(selected);
      if (id !== generation) return;
      setSnapshot(data);
      setLoadedRange(selected);
      setFailure('');
    } catch (error) {
      if (id === generation) setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      if (id === generation) setLoading(false);
      void loadDesktops();
    }
  }

  function open(tab: MobileTab): void {
    select(tab);
    window.scrollTo(0, 0);
  }

  async function act(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setConnectionError('');
    try { await action(); }
    catch (error) { setConnectionError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  const updatePendingLink = (link: MobilePendingPairing | null) =>
    setPendingLink((current) => (current?.id && link?.id && current.id === link.id ? current : link));

  async function loadPendingLink(): Promise<MobilePendingPairing | null> {
    const link = await desktop.pendingPairingLink();
    updatePendingLink(link);
    if (link) {
      setConnectionError('');
      open('connection');
    }
    return link;
  }

  async function finishPair(result: { snapshot: MobileSnapshot | null }): Promise<void> {
    // A desktop added below others leaves Settings open on the updated list.
    if ((await loadDesktops())?.desktops.length !== 1) return;
    setSnapshot(result.snapshot ?? undefined);
    setLoadedRange(result.snapshot ? MOBILE_DEFAULT_RANGE : undefined);
    setRange(MOBILE_DEFAULT_RANGE);
    if (!pendingLink()) open('dashboard');
    if (!result.snapshot) void refresh();
  }

  async function pair(code: string | null): Promise<boolean> {
    let done = false;
    await act(async () => {
      const value = code ?? await desktop.scan();
      if (!value) return;
      const result = await desktop.pair(value);
      done = true;
      await finishPair(result);
    });
    // A failed confirmation can still leave the desktop saved, pending a retry.
    if (!done) void loadDesktops();
    return done;
  }

  async function confirmPendingLink(id: string): Promise<void> {
    let done = false;
    await act(async () => {
      try {
        const result = await desktop.confirmPairingLink(id);
        done = true;
        setPendingLink((current) => current?.id === id ? null : current);
        await finishPair(result);
      } finally {
        setPendingLink((current) => current?.id === id ? null : current);
      }
    });
    if (!done) {
      void loadDesktops();
      void desktop.pendingPairingLink().then(updatePendingLink);
    }
  }

  const dismissPendingLink = (id: string) => act(async () => {
    await desktop.dismissPairingLink(id);
    setPendingLink((current) => current?.id === id ? null : current);
    updatePendingLink(await desktop.pendingPairingLink());
  });

  const forget = (removed: MobileDesktop) => act(async () => {
    await desktop.forget(removed.id);
    const next = await loadDesktops();
    if (next?.desktops.length) {
      if (removed.state === 'connected') void refresh();
      return;
    }
    generation++;
    setSnapshot(undefined);
    setLoadedRange(undefined);
    setFailure('');
    setLoading(false);
  });

  const reorder = (ids: string[]) => act(async () => { setList(await desktop.reorder(ids)); });
  const addDesktop = () => act(async () => { await desktop.addDesktop(); });

  onMount(() => {
    void desktop.scanSupported().then(setCanScan).catch(() => undefined);
    void Promise.all([loadDesktops(), loadPendingLink()]).then(([value]) => {
      if (value?.desktops.length) return refresh();
      open('connection');
      setLoading(false);
    });
    const current = () => { if (!document.hidden && !loading() && !busy()) void refresh(); };
    const switchTab = (event: Event) => {
      const value: unknown = event instanceof CustomEvent ? event.detail : null;
      if (value === 'dashboard' || value === 'activity' || value === 'connection') open(value);
      if (value === 'connection') void loadDesktops();
    };
    const reload = () => { if (!loading()) void refresh(); };
    const pairingLink = () => { void loadPendingLink(); };
    window.addEventListener('spillway-tab', switchTab);
    window.addEventListener('spillway-refresh', reload);
    window.addEventListener('spillway-pairing', pairingLink);
    const scheme = () => setDark(colorScheme.matches);
    const timer = window.setInterval(current, REFRESH_MS);
    document.addEventListener('visibilitychange', current);
    colorScheme.addEventListener('change', scheme);
    onCleanup(() => {
      window.clearInterval(timer);
      window.removeEventListener('spillway-tab', switchTab);
      window.removeEventListener('spillway-refresh', reload);
      window.removeEventListener('spillway-pairing', pairingLink);
      document.removeEventListener('visibilitychange', current);
      colorScheme.removeEventListener('change', scheme);
    });
  });

  return (
    <div class="app-shell" classList={{ editing: editing() }}>
      <main aria-label={tab() === 'dashboard' ? 'Quota' : tab() === 'activity' ? 'Activity Overview' : 'Settings'}>
        <div class="page">
          <Show when={tab() === 'connection'} fallback={
            <Show when={paired()} fallback={<div class="card empty"><p>Connect to Spillway desktop to see usage and quotas.</p><button class="button primary" onClick={() => open('connection')}>Pair desktop</button></div>}>
              <Show when={failure()}><div class="notice" role="status">{failure()}{visibleSnapshot() ? ' Showing the last successful update.' : ''}</div></Show>
              <Show when={tab() === 'activity'}>
                <div class="segments ranges" aria-label="Activity range">
                  <For each={MOBILE_RANGES}>{(option) => <button aria-pressed={range() === option} onClick={() => { setRange(option); void refresh(); }}>{RANGE_LABEL[option]}</button>}</For>
                </div>
              </Show>
              <Show when={visibleSnapshot()}
                fallback={<Show when={loading()}><div class="card empty" role="status">Reading Spillway desktop…</div></Show>}>
                {(data) => <Show when={tab() === 'dashboard'} fallback={<Overview snapshot={data()} theme={theme()} />}><Dashboard snapshot={data()} /></Show>}
              </Show>
            </Show>
          }>
            <Connection list={list()} pendingLink={pendingLink()} busy={busy()} canScan={canScan()} error={connectionError()} onEditing={setEditing}
              onPair={pair} onConfirmLink={(id) => void confirmPendingLink(id)} onDismissLink={(id) => void dismissPendingLink(id)}
              onForget={(removed) => void forget(removed)} onReorder={(ids) => void reorder(ids)} onAdd={() => void addDesktop()} />
            <Show when={paired() && snapshot()}>{(data) => <LiveActivitySettings snapshot={data()} />}</Show>
          </Show>
        </div>
      </main>
    </div>
  );
}

render(() => <App />, document.getElementById('root')!);
