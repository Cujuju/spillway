import { createSignal, Show } from 'solid-js';
import { render } from 'solid-js/web';
import './styles/tokens.css';
import './styles/base.css';
import './styles/appShell.css';
import './styles/components.css';
import './styles/componentSurfaces.css';
import './styles/componentRows.css';
import './styles/dashboard.css';
import './styles/dashboardAccounts.css';
import './styles/providerBands.css';
import './styles/providerBandsLayout.css';
import '@cujuju/solidjs-kv-tooltip/styles.css';
import './styles/activity.css';
import './styles/activityTables.css';
import './styles/pool.css';
import './styles/account.css';
import './styles/thinking.css';
import './styles/pages.css';
import './styles/sectionedPages.css';
import './styles/providerDialogs.css';
import { APP_NAME } from '@shared/app';
import { setHourCycle } from '@shared/timeFormat';
import { createWebApi, fetchAuthStatus, loginWithToken } from './lib/webApi';
import { watchInstances } from './lib/instances';
import { ownRestartPending, resumeUpdateRestart } from './lib/updateRestart';

function WebLogin() {
  const [token, setToken] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    const value = token().trim();
    if (!value || busy()) return;
    setBusy(true);
    setError(null);
    try {
      await loginWithToken(value);
      location.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <div class="boot-state" style={{ height: '100%' }}>
      <form class="card" style={{ width: 'min(100%, 380px)', display: 'grid', gap: 'var(--spacing-3)' }} onSubmit={(e) => void submit(e)}>
        <div style={{ 'font-size': 'var(--text-header)', 'font-weight': '600' }}>{APP_NAME}</div>
        <div class="muted" style={{ 'font-size': 'var(--text-body)' }}>Enter the web access token to continue.</div>
        <Show when={ownRestartPending()}>
          <div class="notice info" role="status">Spillway is answering again after the update restart. Sign in to see the result.</div>
        </Show>
        <input
          class="input"
          type="password"
          autocomplete="current-password"
          placeholder="Access token"
          value={token()}
          onInput={(e) => setToken(e.currentTarget.value)}
          autofocus
        />
        <Show when={error()}>
          {(msg) => <div style={{ color: 'var(--color-danger)', 'font-size': 'var(--text-body)' }} role="alert">{msg()}</div>}
        </Show>
        <button class="btn primary" type="submit" disabled={busy() || !token().trim()}>
          {busy() ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  );
}

async function bootApp(): Promise<void> {
  // Before the first render: every date and time format reads it through appLocale().
  setHourCycle(window.api.hourCycle);

  // Platform-specific CSS (macOS title bar) keys off this.
  document.documentElement.dataset.platform = window.api.platform;

  const [{ Root }, { initStore }] = await Promise.all([import('./Root'), import('./store')]);
  // Before the store: a failed startup offers switching back to this Spillway.
  watchInstances();
  void resumeUpdateRestart().catch((err) => console.error('[updates] could not resume the restart check:', err));
  // Never rejects; Root shows its failure with a Retry.
  void initStore();
  render(() => <Root />, document.getElementById('root')!);
  window.api.rendererMounted();
}

async function start(): Promise<void> {
  if (typeof window.api === 'undefined') {
    const status = await fetchAuthStatus();
    if (!status.authenticated) {
      render(() => <WebLogin />, document.getElementById('root')!);
      return;
    }
    window.api = createWebApi(status);
  }
  await bootApp();
}

void start();
