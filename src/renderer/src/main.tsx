import { createSignal, onCleanup, onMount, Show } from 'solid-js';
import { render } from 'solid-js/web';
import './styles/tokens.css';
import './styles/base.css';
import './styles/appShell.css';
import './styles/components.css';
import './styles/componentSurfaces.css';
import './styles/componentRows.css';
import './styles/dashboard.css';
import './styles/dashboardAccounts.css';
import './styles/pace.css';
import './styles/providerBands.css';
import './styles/providerBandsLayout.css';
import '@cujuju/solidjs-kv-tooltip/styles.css';
import './styles/activity.css';
import './styles/activityTables.css';
import './styles/requestColumns.css';
import './styles/pool.css';
import './styles/account.css';
import './styles/thinking.css';
import './styles/pages.css';
import './styles/sectionedPages.css';
import './styles/providerDialogs.css';
import { APP_NAME } from '@shared/app';
import { setHourCycle } from '@shared/timeFormat';
import { webLoginCode } from '@shared/webAccess';
import { createWebApi, fetchAuthStatus, signIn } from './lib/webApi';
import { watchInstances } from './lib/instances';
import { ownRestartPending, watchUpdateRestart } from './lib/updateRestart';

/** Constant username, so password managers save the token as this site's login. */
const LOGIN_USERNAME = 'spillway';
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function WebLogin(props: { initialError: string | null }) {
  const [token, setToken] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal(props.initialError);

  // Opening a sign-in link over this page only changes the fragment, which doesn't load it.
  const onHashChange = () => { if (webLoginCode(location.hash)) location.reload(); };
  onMount(() => window.addEventListener('hashchange', onHashChange));
  onCleanup(() => window.removeEventListener('hashchange', onHashChange));

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    const value = token().trim();
    if (!value || busy()) return;
    setBusy(true);
    setError(null);
    try {
      await signIn({ token: value });
      location.reload();
    } catch (err) {
      setError(errorText(err));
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
        <input type="text" name="username" autocomplete="username" value={LOGIN_USERNAME} readOnly hidden />
        <input
          class="input"
          type="password"
          name="password"
          aria-label="Access token"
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
  void watchUpdateRestart().catch((err) => console.error('[updates] could not follow update restarts:', err));
  // Never rejects; Root shows its failure with a Retry.
  void initStore();
  render(() => <Root />, document.getElementById('root')!);
  window.api.rendererMounted();
}

/** Signs in with a one-time link's code, dropping it from the address bar and history first. Returns why it failed. */
async function signInFromLink(): Promise<string | null> {
  const code = webLoginCode(location.hash);
  if (!code) return null;
  history.replaceState(null, '', location.pathname + location.search);
  try {
    await signIn({ code });
    return null;
  } catch (err) { return errorText(err); }
}

async function start(): Promise<void> {
  if (typeof window.api === 'undefined') {
    const linkError = await signInFromLink();
    const status = await fetchAuthStatus();
    if (!status.authenticated) {
      render(() => <WebLogin initialError={linkError} />, document.getElementById('root')!);
      return;
    }
    window.api = createWebApi(status);
  }
  await bootApp();
}

void start();
