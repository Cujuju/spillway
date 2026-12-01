import { Network } from '@/lib/icons';
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import { render } from 'solid-js/web';
import { MOBILE_DEFAULT_RANGE, MOBILE_RANGES, type MobileRange, type MobileSnapshot, type MobileTransport } from '@shared/mobileCompanion';
import { resolveTheme } from '@shared/themes';
import { paintTheme } from '@/lib/theme';
import logo from '../../resources/icon.png';
import { Dashboard } from './Dashboard';
import { Overview } from './Overview';
import { desktop, type MobileTab } from './desktop';
import '@/styles/tokens.css';
import './mobile.css';

const REFRESH_MS = 30_000;
const RANGE_LABEL: Record<MobileRange, string> = { '24h': '24 hours', '7d': '7 days', '30d': '30 days', '90d': '90 days' };
const TRANSPORT_LABEL: Record<MobileTransport, string> = { tailcat: 'Tailcat', tailscale: 'Tailscale', simulator: 'Simulator' };
function App() {
  const [tab, select] = createSignal<MobileTab>('dashboard');
  const [transport, setTransport] = createSignal<MobileTransport | null>(null);
  const [snapshot, setSnapshot] = createSignal<MobileSnapshot>();
  const [range, setRange] = createSignal<MobileRange>(MOBILE_DEFAULT_RANGE);
  const [loadedRange, setLoadedRange] = createSignal<MobileRange>();
  const [loading, setLoading] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [failure, setFailure] = createSignal('');
  const [connectionError, setConnectionError] = createSignal('');
  const [editing, setEditing] = createSignal(false);
  const [code, setCode] = createSignal('');
  const colorScheme = matchMedia('(prefers-color-scheme: dark)');
  const [dark, setDark] = createSignal(colorScheme.matches);
  const visibleSnapshot = () => tab() === 'dashboard' || loadedRange() === range() ? snapshot() : undefined;
  const theme = createMemo(() => resolveTheme(snapshot()?.theme ?? 'tonal', dark()));
  let generation = 0;
  let content!: HTMLElement;

  createEffect(() => {
    paintTheme(document.documentElement, theme());
  });
  createEffect(() => {
    void desktop.chrome({
      scheme: snapshot()?.theme === 'system' ? 'system' : theme().scheme,
      accent: theme().palette.accentLight,
      tab: tab(),
      editing: editing() ? 'true' : 'false',
      refresh: transport() ? loading() ? 'busy' : 'ready' : 'hidden',
    }).catch(() => undefined);
  });

  async function refresh(): Promise<void> {
    if (!transport()) return;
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
    }
  }

  function open(tab: MobileTab): void {
    select(tab);
    content.scrollTop = 0;
  }

  async function pair(): Promise<void> {
    setBusy(true);
    setConnectionError('');
    try {
      const paired = await desktop.pair(code().trim());
      setTransport(paired.transport);
      setSnapshot(paired.snapshot);
      setLoadedRange(MOBILE_DEFAULT_RANGE);
      setRange(MOBILE_DEFAULT_RANGE);
      setCode('');
      open('dashboard');
    } catch (error) { setConnectionError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  async function forget(): Promise<void> {
    setBusy(true);
    setConnectionError('');
    try {
      await desktop.forget();
      generation++;
      setTransport(null);
      setSnapshot(undefined);
      setLoadedRange(undefined);
      setFailure('');
      setLoading(false);
    } catch (error) { setConnectionError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  onMount(() => {
    void desktop.status().then((mode) => {
      setTransport(mode);
      if (mode) return refresh();
      open('connection');
      setLoading(false);
    }).catch((error: unknown) => {
      setConnectionError(String(error));
      open('connection');
      setLoading(false);
    });
    const current = () => { if (!document.hidden && !loading() && !busy()) void refresh(); };
    const switchTab = (event: Event) => {
      const value: unknown = event instanceof CustomEvent ? event.detail : null;
      if (value === 'dashboard' || value === 'activity' || value === 'connection') open(value);
    };
    const reload = () => void refresh();
    window.addEventListener('spillway-tab', switchTab);
    window.addEventListener('spillway-refresh', reload);
    const scheme = () => setDark(colorScheme.matches);
    const timer = window.setInterval(current, REFRESH_MS);
    document.addEventListener('visibilitychange', current);
    colorScheme.addEventListener('change', scheme);
    onCleanup(() => {
      window.clearInterval(timer);
      window.removeEventListener('spillway-tab', switchTab);
      window.removeEventListener('spillway-refresh', reload);
      document.removeEventListener('visibilitychange', current);
      colorScheme.removeEventListener('change', scheme);
    });
  });

  return (
    <div class="app-shell" classList={{ editing: editing() }}>
      <header class="masthead">
        <div class="brand"><img src={logo} alt="" /><span>Spillway</span></div>
      </header>
      <main ref={content}>
        <div class="page">
          <div class="page-title">
            <Show when={tab() === 'activity'}><span class="eyebrow">Activity</span></Show>
            <h1>{tab() === 'dashboard' ? 'Quota Management' : tab() === 'activity' ? 'Overview' : 'Connection'}</h1>
          </div>
          <Show when={tab() === 'connection'} fallback={
            <Show when={transport()} fallback={<div class="card empty"><p>Connect to Spillway desktop to see usage and quotas.</p><button class="button primary" onClick={() => open('connection')}>Pair desktop</button></div>}>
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
            <section class="card connection">
              <div class="connection-icon"><Network size={24} /></div>
              <Show when={transport()} fallback={
                <form onSubmit={(event) => { event.preventDefault(); document.activeElement instanceof HTMLElement && document.activeElement.blur(); void pair(); }}>
                  <h2>Pair Spillway desktop</h2>
                  <p class="secondary">On your desktop, open Settings → Mobile, enable access, and copy a pairing code.</p>
                  <label for="pair-code">Pairing code</label>
                  <input id="pair-code" type="password" autocomplete="off" enterkeyhint="go" spellcheck={false} autocapitalize="off"
                    placeholder="Paste pairing code" onFocus={() => setEditing(true)} onBlur={() => setEditing(false)} value={code()} onInput={(event) => setCode(event.currentTarget.value)} />
                  <button class="button primary" disabled={!code().trim() || busy()}>Connect</button>
                </form>
              }>
                {(mode) => <>
                  <h2>Paired with Spillway</h2>
                  <p class="secondary">Transport: {TRANSPORT_LABEL[mode()]}</p>
                  <button class="button" disabled={busy()} onClick={() => void forget()}>Disconnect iPhone</button>
                </>}
              </Show>
              <Show when={connectionError()}><p class="notice" role="alert">{connectionError()}</p></Show>
            </section>
          </Show>
        </div>
      </main>
    </div>
  );
}

render(() => <App />, document.getElementById('root')!);
