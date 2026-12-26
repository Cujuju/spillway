import { createSignal, For, onCleanup, onMount, Show, untrack } from 'solid-js';
import { REMOTE_LABEL_MAX, type NearbySpillway, type RemoteInstanceDraft, type RemoteLinkResult, type RemoteSaveResult } from '@shared/remoteInstances';
import { PAIRING_CODE_DIGITS, PAIRING_TTL_MINUTES, pairingDigits } from '@shared/webAccess';
import { Dialog, Notice } from './ui';

// Saved tokens never return to the renderer; the placeholder marks one saved.
const SAVED_TOKEN_PLACEHOLDER = '••••••••';
export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Asks first: anyone on the network can announce any name, and a browser can't check the certificate. */
export function OpenWebPage(props: { name: string; address: string; onClose: () => void }) {
  return (
    <Dialog title={`Open ${props.name}'s web page?`} onClose={props.onClose} actions={<>
      <button type="button" class="btn" onClick={() => props.onClose()}>Cancel</button>
      <button type="button" class="btn primary" onClick={() => { void window.api.openExternal(`https://${props.address}`); props.onClose(); }}>Open {props.address}</button>
    </>}>
      <p>Your browser warns about its certificate, because Spillway makes its own. Continue only on a network you trust.</p>
      <p class="secondary">A fake page there could steal the access token or sign-in link you enter. If you can, use the computer's Tailscale address, or run <code>spillway-headless --link-code</code> on a headless one.</p>
    </Dialog>
  );
}

/** Has the found computer show a code, and links it once that code is typed here. */
export function LinkNearby(props: { found: NearbySpillway; onClose: () => void }) {
  const [code, setCode] = createSignal('');
  const [step, setStep] = createSignal<'asking' | 'shown' | 'linking' | 'failed'>('asking');
  const [error, setError] = createSignal('');
  const [problems, setProblems] = createSignal<string[] | null>(null);
  const [opening, setOpening] = createSignal(false);
  let input: HTMLInputElement | undefined;
  let closed = false;
  const ask = async () => {
    setStep('asking'); setError(''); setCode('');
    try {
      await window.api.askNearby(props.found.id);
      if (closed) return;
      setStep('shown');
      input?.focus();
    } catch (e) { if (!closed) { setError(errorText(e)); setStep('failed'); } }
  };
  const submit = async () => {
    if (step() !== 'shown' || !pairingDigits(code())) return;
    setStep('linking'); setError('');
    try {
      const result = await window.api.linkNearby(code());
      if (result.problems.length === 0) props.onClose();
      else setProblems(result.problems);
    } catch (e) { setError(errorText(e)); setCode(''); setStep('shown'); input?.focus(); }
  };
  onMount(() => void ask());
  onCleanup(() => {
    closed = true;
    void window.api.cancelNearby().catch(() => undefined);
  });
  return (
    <Dialog title={`Link ${props.found.name}`} onClose={props.onClose} actions={
      <Show when={!problems()} fallback={<button type="button" class="btn" onClick={() => props.onClose()}>Done</button>}>
        <button type="button" class="btn" onClick={() => setOpening(true)}>Open web page</button>
        <button type="button" class="btn" disabled={step() === 'asking' || step() === 'linking'} onClick={() => void ask()}>New code</button>
        <button type="button" class="btn" onClick={() => props.onClose()}>Cancel</button>
        <button type="button" class="btn primary" disabled={step() !== 'shown' || !pairingDigits(code())} onClick={() => void submit()}>{step() === 'linking' ? 'Linking…' : 'Link'}</button>
      </Show>
    }>
      <Show when={!problems()} fallback={<p>Linked, except for some of the other computers:</p>}>
        <Show when={step() !== 'asking'} fallback={<p role="status">Asking {props.found.name} for a code…</p>}>
          <Show when={step() !== 'failed'}>
            <p>{props.found.name} now shows an 8-digit code in its Spillway window. Type it here within {PAIRING_TTL_MINUTES} minutes.</p>
            <input class="input pairing-input" ref={input} aria-label="8-digit code" inputmode="numeric" autocomplete="off" placeholder="1234 5678" maxLength={PAIRING_CODE_DIGITS + 1} disabled={step() === 'linking'} value={code()}
              onInput={(e) => setCode(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }} />
            <p class="secondary">No screen there? Run <code>spillway-headless --link-code</code> on it, or sign in to its web page.</p>
          </Show>
        </Show>
      </Show>
      <Show when={error()}><Notice tone="error" role="alert">{error()}</Notice></Show>
      <For each={problems()}>{(problem) => <Notice tone="error" role="alert">{problem}</Notice>}</For>
      <Show when={opening()}><OpenWebPage name={props.found.name} address={props.found.address} onClose={() => setOpening(false)} /></Show>
    </Dialog>
  );
}

/** Links the computer a sign-in link came from. */
export function PasteSignInLink(props: { onClose: () => void; onLinked: (result: RemoteLinkResult) => void }) {
  const [link, setLink] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  let input!: HTMLInputElement;
  onMount(() => input.focus());
  const submit = async () => {
    if (busy() || !link().trim()) return;
    setBusy(true); setError('');
    try { props.onLinked(await window.api.linkInstance(link())); }
    catch (e) { setError(errorText(e)); setBusy(false); }
  };
  return (
    <Dialog title="Link another computer" onClose={props.onClose} actions={<>
      <button type="button" class="btn" onClick={() => props.onClose()}>Cancel</button>
      <button type="button" class="btn primary" disabled={busy() || !link().trim()} onClick={() => void submit()}>{busy() ? 'Linking…' : 'Link'}</button>
    </>}>
      <p>On the other computer, open Settings → Instances, select <strong>Show link</strong> and copy it. On a headless one, run <code>spillway-headless --login-url</code>.</p>
      <div class="form">
        <label class="form-field">
          <span>Sign-in link</span>
          <input class="input" ref={input} aria-label="Sign-in link" type="password" autocomplete="off" value={link()} onInput={(e) => setLink(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }} />
          <span class="form-help">It is also linked to the other computers here.</span>
        </label>
      </div>
      <Show when={error()}><Notice tone="error" role="alert">{error()}</Notice></Show>
    </Dialog>
  );
}

/** Edits a linked computer, or links one by its address and access token. */
export function InstanceDialog(props: { start: RemoteInstanceDraft; onClose: () => void; onSaved: (result: RemoteSaveResult) => void }) {
  // Seeded once; the dialog owns the draft from here.
  const start = untrack(() => props.start);
  const [draft, setDraft] = createSignal(start);
  const [busy, setBusy] = createSignal(false);
  const [message, setMessage] = createSignal(''), [error, setError] = createSignal('');
  const update = <K extends keyof RemoteInstanceDraft>(key: K, value: RemoteInstanceDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const action = async (work: () => Promise<void>) => {
    setBusy(true); setError(''); setMessage('');
    try { await work(); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  };
  const test = (d: RemoteInstanceDraft) => action(async () => {
    const result = await window.api.testRemoteInstance(d);
    if (result.connection === 'online') setMessage(result.message);
    else setError(result.message);
  });
  const save = (d: RemoteInstanceDraft) => {
    const { onSaved } = props;
    return action(async () => { onSaved(await window.api.saveRemoteInstance(d)); });
  };
  return (
    <Dialog title={start.id ? `Edit ${start.label}` : 'Link with an access token'} onClose={props.onClose} actions={<>
      <button type="button" class="btn" onClick={() => props.onClose()}>Cancel</button>
      <button type="button" class="btn" disabled={busy()} onClick={() => void test(draft())}>Test</button>
      <button type="button" class="btn primary" disabled={busy()} onClick={() => void save(draft())}>Save</button>
    </>}>
      <div class="form">
        <label class="form-field">
          <span>Name</span>
          <input class="input" aria-label="Instance name" maxLength={REMOTE_LABEL_MAX} value={draft().label} onInput={(e) => update('label', e.currentTarget.value)} />
        </label>
        <label class="form-field">
          <span>Address</span>
          <input class="input" aria-label="Instance address" value={draft().url} onInput={(e) => update('url', e.currentTarget.value)} />
          <span class="form-help">Such as https://server.tailnet.ts.net or http://100.64.0.2:47331. For one on the local network, copy it there with its #pin= part; http:// works only over Tailscale.</span>
        </label>
        <label class="form-field">
          <span>Access token</span>
          <input class="input" aria-label="Instance access token" type="password" autocomplete="off" placeholder={start.id ? SAVED_TOKEN_PLACEHOLDER : ''} value={draft().token} onInput={(e) => update('token', e.currentTarget.value)} />
          <span class="form-help">{start.id ? 'Saved; type to replace.' : 'On that computer, in Settings → Instances → Advanced, or printed by spillway-headless --print-token. Once linked, it can be rotated without linking again.'}</span>
        </label>
      </div>
      <Show when={message()}><Notice tone="info" role="status">{message()}</Notice></Show>
      <Show when={error()}><Notice tone="error" role="alert">{error()}</Notice></Show>
    </Dialog>
  );
}
