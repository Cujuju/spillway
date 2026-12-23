import CheckCircle2 from 'lucide-solid/icons/circle-check';
import ExternalLink from 'lucide-solid/icons/external-link';
import LoaderCircle from 'lucide-solid/icons/loader-circle';
import { createMemo, createResource, createSignal, createUniqueId, For, Match, onCleanup, onMount, Show, Switch } from 'solid-js';
import { remoteOAuthFlow, type Credential, type OAuthStart } from '@shared/types';
import { providerLabel } from '@shared/trayValues';
import { activeInstance } from '../lib/instances';
import { createOAuthSession, type OAuthSessionStep } from '../lib/oauthSession';
import { OAUTH_PROVIDERS } from '../lib/providers';
import { CopyButton, Dialog, Notice, ProviderGlyph } from './ui';

const ICON_PX = 16;

type Step = { kind: 'pick' } | OAuthSessionStep;
/** `accepted`: the proxy holds a pasted callback; another would overwrite it before the token exchange finishes. */
type CallbackPhase = 'idle' | 'sending' | 'accepted';

/** Provider picker → sign-in link → poll until saved. `target` skips the picker and signs that login in again. */
export function AddAccountDialog(props: { target?: Credential; onClose: () => void }) {
  const [step, setStep] = createSignal<Step>({ kind: 'pick' });
  const [pluginProviders] = createResource(async () => {
    const list = await window.api.plugins().catch(() => null);
    return (list?.plugins ?? [])
      .filter((plugin) => plugin.loaded)
      .flatMap((plugin) => plugin.oauthProviders)
      .filter((p) => !OAUTH_PROVIDERS.some((builtIn) => builtIn.id === p.id))
      .map((p) => ({ ...p, hint: 'Plugin' }));
  });
  const providers = createMemo(() => [...OAUTH_PROVIDERS, ...(pluginProviders() ?? [])]);
  const labelOf = (id: string | null) => providers().find((p) => p.id === id)?.label ?? providerLabel(id ?? '');
  const [callbackInput, setCallbackInput] = createSignal('');
  const [callbackError, setCallbackError] = createSignal<string | null>(null);
  const [callbackPhase, setCallbackPhase] = createSignal<CallbackPhase>('idle');
  const callbackErrorId = createUniqueId();
  /** The browser can't reach this proxy's localhost callback, so pasting is the usual way to finish. */
  const signingInRemotely = () => !!window.api.isWeb || activeInstance() !== undefined;
  /** A local user who picked "sign in with a code" for a browser on another computer. */
  const [remoteChosen, setRemoteChosen] = createSignal(false);
  const remote = () => signingInRemotely() || remoteChosen();
  const signIn = createOAuthSession(
    {
      start: (target) => window.api.oauthStart(target),
      status: (state) => window.api.oauthStatus(state),
      cancel: (state) => window.api.oauthCancel(state),
      submit: (state, input) => window.api.oauthSubmitCallback(state, input),
    },
    setStep,
  );
  onCleanup(signIn.dispose);

  /** Bumped per sign-in, so a paste from a replaced one leaves the new form alone. */
  let formRun = 0;
  /** A failed paste keeps the session polling so a typo can be fixed and retried. */
  const submitCallback = async () => {
    if (callbackPhase() !== 'idle') return;
    const run = formRun;
    setCallbackPhase('sending');
    setCallbackError(null);
    try {
      const applied = await signIn.submit(callbackInput());
      if (run !== formRun) return;
      setCallbackPhase(applied ? 'accepted' : 'idle');
      if (applied) setCallbackInput('');
    } catch (e) {
      if (run !== formRun) return;
      setCallbackPhase('idle');
      setCallbackError((e as Error).message);
    }
  };

  const start = (provider: string) => {
    formRun++;
    setCallbackPhase('idle');
    setCallbackInput('');
    setCallbackError(null);
    void signIn.start({ provider, credentialId: props.target?.id, remote: remote() });
  };

  /** Restarts the sign-in in the provider's mode that needs no localhost redirect. */
  const switchToRemote = (provider: string) => {
    setRemoteChosen(true);
    start(provider);
  };

  const restart = () => {
    const target = props.target;
    if (target) start(target.authMode === 'cli' ? 'antigravity-cli' : target.provider);
    else setStep({ kind: 'pick' });
  };
  onMount(() => { if (props.target) restart(); });

  const close = () => {
    signIn.abandon();
    props.onClose();
  };
  /** A redirect or pasted-code sign-in; the device flow has its own view. */
  const waiting = () => {
    const s = step();
    return s.kind === 'waiting' && s.session.flow !== 'device' ? s : null;
  };
  const deviceWaiting = () => {
    const s = step();
    return s.kind === 'waiting' && s.session.flow === 'device' ? { provider: s.provider, session: s.session } : null;
  };

  const manualCallback = (w: { provider: string; session: OAuthStart }) => (
    <form class="oauth-callback" onSubmit={(e) => { e.preventDefault(); void submitCallback(); }}>
      <Show
        when={w.session.flow === 'code'}
        fallback={
          <p class="secondary">
            Signing in from another computer? When the browser finishes, it lands on a page that may not load, or shows a code. Copy that page's
            address, or the code, and paste it here.
          </p>
        }
      >
        <p class="secondary">After you sign in, {labelOf(w.provider)} shows an authorization code or callback URL. Copy it and paste it here.</p>
      </Show>
      <div class="row">
        <input
          class="input wide"
          aria-label={w.session.flow === 'code' ? 'Sign-in code or callback URL' : 'Redirected address or code'}
          placeholder={w.session.flow === 'code' ? 'Paste the code or callback URL' : 'http://localhost:…/callback?code=… or code'}
          autocomplete="off"
          spellcheck={false}
          aria-invalid={callbackError() !== null}
          aria-describedby={callbackError() === null ? undefined : callbackErrorId}
          readOnly={callbackPhase() !== 'idle'}
          value={callbackInput()}
          onInput={(e) => setCallbackInput(e.currentTarget.value)}
        />
        <button type="submit" class="btn primary" disabled={callbackPhase() !== 'idle' || !callbackInput().trim()}>
          {callbackPhase() === 'accepted' ? 'Sent' : 'Complete sign-in'}
        </button>
      </div>
      <Show when={callbackError()}>{(message) => <Notice tone="error" id={callbackErrorId} role="alert">{message()}</Notice>}</Show>
    </form>
  );

  return (
    <Dialog
      title={props.target ? 'Sign in again' : 'Add account'}
      onClose={close}
      actions={
        <Switch fallback={<button class="btn" onClick={close}>Cancel</button>}>
          <Match when={step().kind === 'done'}>
            <Show when={!props.target}>
              <button class="btn" onClick={() => setStep({ kind: 'pick' })}>Add another</button>
            </Show>
            <button class="btn primary" onClick={props.onClose}>Done</button>
          </Match>
          <Match when={step().kind === 'error'}>
            <button class="btn" onClick={close}>Close</button>
            <button class="btn primary" onClick={restart}>Try again</button>
          </Match>
        </Switch>
      }
    >
      <Switch>
        <Match when={step().kind === 'pick'}>
          <p class="secondary">Pick a provider, then sign in with its link; the proxy stores the login.</p>
          <div class="provider-grid">
            <For each={providers()}>
              {(p) => (
                <button class="provider-card" onClick={() => start(p.id)}>
                  <ProviderGlyph provider={p.id} size="lg" />
                  <span>
                    <strong>{p.label}</strong>
                    <span class="muted">{p.hint}</span>
                  </span>
                </button>
              )}
            </For>
          </div>
        </Match>
        <Match when={step().kind === 'starting'}>
          <div class="oauth-wait">
            <LoaderCircle size={ICON_PX} class="spin" /> Starting {labelOf((step() as { provider: string }).provider)} sign-in…
          </div>
        </Match>
        <Match when={deviceWaiting()}>
          {(w) => (
            <>
              <p>
                Open the {labelOf(w().provider)} verification page on any device
                <Show when={w().session.userCode}> and enter this code</Show>
                <Show when={props.target}>{(t) => <>, then sign in as <strong>{t().email ?? t().label}</strong></>}</Show>. Nothing to paste back:
                this window finishes on its own.
              </p>
              <Show when={w().session.userCode}>
                {(code) => <div class="device-code" aria-label="Device code">{code()}</div>}
              </Show>
              <div class="row">
                <Show when={w().session.userCode}>{(code) => <CopyButton value={code()} what="code" label="Copy code" />}</Show>
                <CopyButton value={w().session.url} what="link" label="Copy link" />
                <button class="btn primary" onClick={() => void window.api.openExternal(w().session.url)}>
                  <ExternalLink size={14} /> Open verification page
                </button>
              </div>
              <div class="oauth-wait">
                <LoaderCircle size={ICON_PX} class="spin" /> Waiting for you to approve the sign-in at {labelOf(w().provider)}…
              </div>
            </>
          )}
        </Match>
        <Match when={waiting()}>
          {(w) => (
            <>
              <Show
                when={props.target}
                fallback={
                  <p>
                    Open the {labelOf(w().provider)} sign-in link in your browser. Adding another account? A browser signed in to {labelOf(w().provider)}{' '}
                    signs in as that account again, so copy the link into a private window, or sign out first.
                  </p>
                }
              >
                {(t) => (
                  <p>
                    <Show
                      when={t().authMode === 'cli'}
                      fallback={
                        <>
                          Open the {labelOf(w().provider)} sign-in link and sign in as <strong>{t().email ?? t().label}</strong>. The proxy replaces this login's
                          tokens and keeps its settings; another account is refused. If your browser is signed in to a different account, use a private window.
                        </>
                      }
                    >
                      Open the {labelOf(w().provider)} sign-in link and sign in as <strong>{t().email ?? t().label}</strong>. This refreshes the official{' '}
                      <code>agy</code> CLI login used for Antigravity quota lookups.
                    </Show>
                  </p>
                )}
              </Show>
              <div class="row">
                <CopyButton value={w().session.url} what="link" label="Copy link" />
                <button class="btn primary" onClick={() => void window.api.openExternal(w().session.url)}>
                  <ExternalLink size={14} /> Open in browser
                </button>
              </div>
              <div class="oauth-wait">
                <LoaderCircle size={ICON_PX} class="spin" /> Waiting for you to finish signing in to {labelOf(w().provider)}…
              </div>
              <Show
                when={remote() || w().session.flow === 'code'}
                fallback={
                  <details class="inspect-details">
                    <summary>Signing in on another computer?</summary>
                    <Show when={remoteOAuthFlow(w().provider)}>
                      <button class="btn" onClick={() => switchToRemote(w().provider)}>
                        Sign in with a code instead
                      </button>
                    </Show>
                    {manualCallback(w())}
                  </details>
                }
              >
                {manualCallback(w())}
              </Show>
            </>
          )}
        </Match>
        <Match when={step().kind === 'done'}>
          <div class="oauth-wait" style={{ color: 'var(--color-green)' }}>
            <CheckCircle2 size={ICON_PX} />{' '}
            {props.target ? `${props.target.label} signed in again.` : `${labelOf((step() as { provider: string }).provider)} account added.`} Its limits are
            being looked up.
          </div>
        </Match>
        <Match when={step().kind === 'error'}>
          <Notice tone="error">{(step() as { message: string }).message}</Notice>
        </Match>
      </Switch>
    </Dialog>
  );
}
