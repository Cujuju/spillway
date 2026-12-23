import { createEffect, createMemo, createSignal, onCleanup, onMount, Show } from 'solid-js';
import { render } from 'solid-js/web';
import { MOBILE_DEFAULT_RANGE, type MobileRange, type MobileSnapshot } from '@shared/mobileCompanion';
import { EMPTY_DISPLAY_ORDER, quotaActivityContent, type MobileDisplayOrder } from '@shared/mobileQuotaActivity';
import { resolveTheme } from '@shared/themes';
import { createReconciled } from '@/lib/reconciled';
import { paintTheme } from '@/lib/theme';
import { ActivityToolbar, filterBuckets, FilterSheet, NO_FILTER, type ActivityFilter } from './ActivityFilters';
import { Connection } from './Connection';
import { Dashboard } from './Dashboard';
import { Graphs } from './Graphs';
import { createLiveActivity, LiveActivityEntry, LiveActivityScreen } from './LiveActivitySettings';
import { DashboardSettingsEntry, DashboardSettingsScreen } from './OrderSettings';
import { Overview } from './Overview';
import { ResetSettingsEntry, ResetSettingsScreen } from './ResetSettings';
import { desktop, type MobileDesktop, type MobileDesktops, type MobilePendingPairing, type MobileResume, type MobileTab } from './desktop';
import { useSwipeBack } from './swipeBack';
import '@/styles/tokens.css';
import './mobile.css';

const REFRESH_MS = 30_000;
type SettingsSubpage = 'none' | 'live' | 'dashboard' | 'resets';

function App() {
  let mainRef: HTMLElement | undefined;
  const [tab, select] = createSignal<MobileTab>('dashboard');
  const liveActivity = createLiveActivity();
  const [subpage, setSubpage] = createSignal<SettingsSubpage>('none');
  const [displayOrder, setDisplayOrder] = createSignal<MobileDisplayOrder>(EMPTY_DISPLAY_ORDER);
  // Reconciled by id, so a refresh keeps a desktop's open form, its text and the keyboard.
  const [list, setList] = createReconciled<MobileDesktops | undefined>(undefined);
  const [listedAt, setListedAt] = createSignal(Date.now());
  const updateList = (next: MobileDesktops) => { setList(next); setListedAt(Date.now()); };
  const paired = () => (list()?.desktops.length ?? 0) > 0;
  const [snapshot, setSnapshot] = createSignal<MobileSnapshot>();
  const [range, setRange] = createSignal<MobileRange>(MOBILE_DEFAULT_RANGE);
  const [loadedRange, setLoadedRange] = createSignal<MobileRange>();
  const [loading, setLoading] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [failure, setFailure] = createSignal('');
  const [connectionError, setConnectionError] = createSignal('');
  const [connectionNotice, setConnectionNotice] = createSignal('');
  const [editing, setEditing] = createSignal(false);
  const [formOpen, setFormOpen] = createSignal(false);
  const [canScan, setCanScan] = createSignal(false);
  const [pendingLink, setPendingLink] = createSignal<MobilePendingPairing | null>(null);
  const colorScheme = matchMedia('(prefers-color-scheme: dark)');
  const [dark, setDark] = createSignal(colorScheme.matches);
  const [filter, setFilter] = createSignal<ActivityFilter>(NO_FILTER);
  const [sheet, setSheet] = createSignal(false);
  // The bridge remembers the last published tab; publishing before resume would overwrite it with the default.
  const [resumed, setResumed] = createSignal(false);
  // A range change keeps the previous range on screen, dimmed, until the new one arrives.
  const stale = () => tab() === 'activity' && loadedRange() !== range();
  const filtered = () => filter().providers !== null || filter().accounts !== null;
  const activity = createMemo(() => {
    const data = snapshot();
    return data && { ...data, buckets: filterBuckets(data, filter()) };
  });
  const theme = createMemo(() => resolveTheme(snapshot()?.theme ?? 'tonal', dark()));
  let generation = 0;
  const liveScreen = () => subpage() === 'live' && paired() && snapshot() && liveActivity.status();
  const dashboardSettings = () => subpage() === 'dashboard' && paired() && snapshot();
  const resetSettings = () => subpage() === 'resets' && paired() && snapshot();
  const activeSubpage = () => tab() === 'connection' && !!(liveScreen() || dashboardSettings() || resetSettings());
  const openSubpage = (next: SettingsSubpage) => { setSubpage(next); window.scrollTo(0, 0); };
  const { swiping } = useSwipeBack({
    mount: () => mainRef,
    canGoBack: activeSubpage,
    onBack: () => open('connection'),
  });

  createEffect(() => {
    if (tab() === 'connection' && paired() && snapshot()) void liveActivity.refresh();
  });

  createEffect(() => {
    paintTheme(document.documentElement, theme());
  });
  createEffect(() => {
    if (!resumed()) return;
    void desktop.chrome({
      scheme: snapshot()?.theme === 'system' ? 'system' : theme().scheme,
      accent: theme().palette.accentLight,
      background: theme().palette.background,
      tab: tab(),
      graphs: 'true',
      // Settings renders its own large title; keep native UINavigationBar hidden on older iOS builds.
      subpage: tab() === 'connection' ? 'true' : 'false',
      editing: editing() || sheet() ? 'true' : 'false',
      form: formOpen() ? 'true' : 'false',
      refresh: paired() && tab() !== 'connection' ? loading() ? 'busy' : 'ready' : 'hidden',
    }).catch(() => undefined);
  });

  async function loadDesktops(): Promise<MobileDesktops | undefined> {
    try {
      const value = await desktop.desktops();
      updateList(value);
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
    setSubpage('none');
    select(tab);
    setSheet(false);
    window.scrollTo(0, 0);
  }

  function updateDisplayOrder(next: MobileDisplayOrder): void {
    setDisplayOrder(next);
    const data = snapshot();
    const status = liveActivity.status();
    const content = data ? quotaActivityContent(data, status?.hidden ?? [], next.providers, status?.style) : undefined;
    void desktop.setDisplayOrder(next, content);
  }

  async function act(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setConnectionError('');
    setConnectionNotice('');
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

  async function link(target: MobileDesktop, url: string | null): Promise<boolean> {
    let done = false;
    await act(async () => {
      const result = await desktop.linkSpillway(target.id, url);
      if (!result) return;
      done = true;
      const others = result.problems === null ? ` ${target.name} is still linking it to the others.` : result.problems.map((problem) => ` ${problem}.`).join('');
      setConnectionNotice(`${result.label} linked to ${target.name}.${others}`);
    });
    return done;
  }

  const reorder = (ids: string[]) => act(async () => { updateList(await desktop.reorder(ids)); });
  const addDesktop = () => act(async () => { await desktop.addDesktop(); });

  /** A page swap (bundled → desktop-served) starts with the previous page's view, not a blank one. */
  function resume(state: MobileResume | null): void {
    if (!state || snapshot()) return;
    setSnapshot(state.snapshot);
    setRange(state.range);
    setLoadedRange(state.loadedRange);
    open(state.tab);
  }

  onMount(() => {
    void desktop.scanSupported().then(setCanScan).catch(() => undefined);
    void desktop.displayOrder().then(setDisplayOrder).catch(() => undefined);
    void desktop.resume().then(resume).finally(() => setResumed(true)).then(() => Promise.all([loadDesktops(), loadPendingLink()])).then(([value]) => {
      if (value?.desktops.length) return refresh();
      open('connection');
      setLoading(false);
    });
    const current = () => { if (!document.hidden && !loading() && !busy()) void refresh(); };
    const switchTab = (event: Event) => {
      const value: unknown = event instanceof CustomEvent ? event.detail : null;
      if (value === 'dashboard' || value === 'graphs' || value === 'activity' || value === 'connection') open(value);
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

  const settingsIndex = () => (
    <div class="page settings-page">
      <header class="settings-header"><h1>Settings</h1></header>
      <div class="settings-index">
        <Connection list={list()} now={listedAt()} pendingLink={pendingLink()} busy={busy()} canScan={canScan()} error={connectionError()} notice={connectionNotice()} onLink={link} onEditing={setEditing} onForm={setFormOpen}
          onPair={pair} onConfirmLink={(id) => void confirmPendingLink(id)} onDismissLink={(id) => void dismissPendingLink(id)}
          onForget={(removed) => void forget(removed)} onReorder={(ids) => void reorder(ids)} onAdd={() => void addDesktop()} />
        <Show when={paired() && snapshot()}>
          <section class="settings-group" aria-labelledby="settings-display">
            <h2 id="settings-display" class="section-label">Display</h2>
            <div class="card settings-rows">
              <DashboardSettingsEntry order={displayOrder()} onOpen={() => openSubpage('dashboard')} />
              <LiveActivityEntry status={liveActivity.status()} onOpen={() => openSubpage('live')} />
            </div>
          </section>
        </Show>
        <Show when={paired() && snapshot()}>{(data) => (
          <section class="settings-group" aria-labelledby="settings-quota">
            <h2 id="settings-quota" class="section-label">Quota</h2>
            <div class="card settings-rows">
              <ResetSettingsEntry snapshot={data()} onOpen={() => openSubpage('resets')} />
            </div>
          </section>
        )}</Show>
      </div>
    </div>
  );

  return (
    <div class="app-shell" classList={{ editing: editing() }}>
      <main ref={mainRef} class="app-main" aria-label={tab() === 'dashboard' ? 'Quota' : tab() === 'graphs' ? 'Graphs' : tab() === 'activity' ? 'Activity Overview' : 'Settings'}>
        <Show when={swiping()}>
          <div class="swipe-panel" data-panel-preview="" aria-hidden="true">{settingsIndex()}</div>
        </Show>
        <div class="swipe-panel" data-panel-active={activeSubpage() ? 'true' : undefined}>
          <Show when={tab() === 'connection' && !activeSubpage()} fallback={
            <div class="page" classList={{ 'live-page': !!liveScreen(), 'subpage-view': !!(dashboardSettings() || resetSettings()) }}>
              <Show when={tab() === 'connection'} fallback={
                <Show when={paired()} fallback={<div class="card empty"><p>Connect to Spillway desktop to see usage and quotas.</p><button class="button primary" onClick={() => open('connection')}>Pair desktop</button></div>}>
                  <Show when={failure()}><div class="notice" role="status">{failure()}{snapshot() ? ' Showing the last successful update.' : ''}</div></Show>
                  <Show when={tab() === 'activity'}>
                    <ActivityToolbar range={range()} pending={stale()} onRange={(option) => { setRange(option); void refresh(); }}
                      filtered={filtered()} onFilters={() => setSheet(true)} />
                  </Show>
                  <Show when={snapshot()}
                    fallback={<Show when={loading()}><div class="card empty" role="status">Reading Spillway desktop…</div></Show>}>
                    {(data) => (
                      <Show when={tab() === 'dashboard'} fallback={
                        <Show when={tab() === 'graphs'} fallback={
                          <div class="activity-body" classList={{ stale: stale() }} aria-busy={stale()}><Overview snapshot={activity()!} theme={theme()} /></div>
                        }><Graphs snapshot={data()} order={displayOrder()} /></Show>
                      }><Dashboard snapshot={data()} order={displayOrder()} onOrderChange={updateDisplayOrder}
                        onOpenResets={() => { open('connection'); setSubpage('resets'); }} /></Show>
                    )}
                  </Show>
                  <Show when={tab() === 'activity' && sheet() && snapshot()}>{(data) =>
                    <FilterSheet snapshot={data()} filter={filter()} onFilter={setFilter} onClose={() => setSheet(false)} />}</Show>
                </Show>
              }>
                <Show when={liveScreen()} fallback={
                  <Show when={dashboardSettings()} fallback={
                    <Show when={resetSettings()}>{(data) =>
                      <ResetSettingsScreen snapshot={data()} onBack={() => open('connection')} onSpent={() => void refresh()} />}</Show>
                  }>{(data) =>
                    <DashboardSettingsScreen snapshot={data()} order={displayOrder()} onChange={updateDisplayOrder} onBack={() => open('connection')} />}</Show>
                }>{(status) => <LiveActivityScreen snapshot={snapshot()!} status={status()} providerOrder={displayOrder().providers} activity={liveActivity} onBack={() => open('connection')} />}</Show>
              </Show>
            </div>
          }>
            {settingsIndex()}
          </Show>
        </div>
      </main>
    </div>
  );
}

render(() => <App />, document.getElementById('root')!);
