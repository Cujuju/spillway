import { createComputed, createEffect, Match, on, onCleanup, Show, Switch } from 'solid-js';
import { lazyRetry } from './lib/lazyRetry';
import { persistedSignal } from './lib/persisted';
import { PairingPrompt } from './components/PairingPrompt';
import { Sidebar } from './components/Sidebar';
import { TitleBar } from './components/TitleBar';
import { TrayIconSync } from './components/TrayIconSync';
import { Notice } from './components/ui';
import { applyTheme, page, setSettingsError, settings, settingsError, type Page } from './store';

let onRouteReady: ((target: Page) => void) | undefined;
const lazyPage = (target: Page, loader: () => Promise<{ default: () => ReturnType<typeof Sidebar> }>) =>
  lazyRetry(loader, { onReady: () => onRouteReady?.(target) });

const Activity = lazyPage('activity', () => import('./pages/Activity').then((m) => ({ default: m.Activity })));
const Dashboard = lazyPage('dashboard', () => import('./pages/Dashboard').then((m) => ({ default: m.Dashboard })));
const Help = lazyPage('help', () => import('./pages/Help').then((m) => ({ default: m.Help })));
const Logs = lazyPage('logs', () => import('./pages/Logs').then((m) => ({ default: m.Logs })));
const Providers = lazyPage('providers', () => import('./pages/Providers').then((m) => ({ default: m.Providers })));
const Proxy = lazyPage('proxy', () => import('./pages/Proxy').then((m) => ({ default: m.Proxy })));
const Settings = lazyPage('settings', () => import('./pages/Settings').then((m) => ({ default: m.Settings })));
const routes = { dashboard: Dashboard, providers: Providers, activity: Activity, proxy: Proxy, logs: Logs, settings: Settings, help: Help };

/** Scroll saves wait for the scrolling to settle, so a fling writes storage once. */
const SCROLL_SAVE_DEBOUNCE_MS = 250;
type ScrollMap = Partial<Record<Page, number>>;
const isScrollMap = (v: unknown): v is ScrollMap =>
  typeof v === 'object' && v !== null && Object.values(v).every((n) => typeof n === 'number' && Number.isFinite(n));

export function App() {
  createEffect(() => applyTheme(settings().general.theme));
  // Each page keeps its own scroll position across page switches and restarts.
  const [scrolls, setScrolls] = persistedSignal<ScrollMap>('pageScroll', {}, isScrollMap);
  let main!: HTMLElement;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingSave: (() => void) | undefined;
  const flushSave = () => {
    clearTimeout(saveTimer);
    pendingSave?.();
    pendingSave = undefined;
  };
  // Swapping pages clamps scrollTop and fires scroll events; ignore them until the lazy route renders and restores.
  let restoring = false;
  let restoreRaf = 0;
  const restoreScroll = (target: Page) => {
    cancelAnimationFrame(restoreRaf);
    restoring = true;
    restoreRaf = requestAnimationFrame(() => {
      restoreRaf = 0;
      if (page() === target) main.scrollTop = scrolls()[target] ?? 0;
      restoring = false;
    });
  };
  onRouteReady = restoreScroll;
  createComputed(on(page, () => {
    flushSave();
    cancelAnimationFrame(restoreRaf);
    restoreRaf = 0;
    restoring = true;
  }));
  const onScroll = () => {
    if (restoring) return;
    clearTimeout(saveTimer);
    const p = page();
    const top = main.scrollTop;
    pendingSave = () => setScrolls({ ...scrolls(), [p]: top });
    saveTimer = setTimeout(flushSave, SCROLL_SAVE_DEBOUNCE_MS);
  };
  window.addEventListener('beforeunload', flushSave);
  onCleanup(() => {
    cancelAnimationFrame(restoreRaf);
    if (onRouteReady === restoreScroll) onRouteReady = undefined;
    window.removeEventListener('beforeunload', flushSave);
    flushSave();
  });
  return (
    <div class="shell">
      <TitleBar />
      <div class="shell-body">
        <Sidebar preload={(target) => routes[target].preload()} />
        <main class="page" ref={main} onScroll={onScroll}>
          {/* These pages give their spare height to one child (log view, board, quota chart) instead of leaving it blank. */}
          <div class="page-inner" classList={{ fill: page() === 'logs' || page() === 'activity' || page() === 'dashboard' }}>
            <Show when={settingsError()}>
              {(message) => (
                <Notice tone="error" class="save-error">
                  <span class="spacer">Settings weren't saved: {message()}</span>
                  <button type="button" class="btn" onClick={() => setSettingsError(null)}>Dismiss</button>
                </Notice>
              )}
            </Show>
            <Switch>
              <Match when={page() === 'dashboard'}><Dashboard /></Match>
              <Match when={page() === 'providers'}><Providers /></Match>
              <Match when={page() === 'activity'}><Activity /></Match>
              <Match when={page() === 'proxy'}><Proxy /></Match>
              <Match when={page() === 'logs'}><Logs /></Match>
              <Match when={page() === 'settings'}><Settings /></Match>
              <Match when={page() === 'help'}><Help /></Match>
            </Switch>
          </div>
        </main>
      </div>
      <TrayIconSync />
      <PairingPrompt />
    </div>
  );
}
