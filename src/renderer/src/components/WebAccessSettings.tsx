import { createResource, createSignal, For, Show } from 'solid-js';
import { dateTimeFormat } from '@shared/timeFormat';
import type { WebAccess, WebAddress, WebLinkInfo } from '@shared/webAccess';
import { signIn } from '../lib/webApi';
import { CopyButton, Dialog, Notice, SettingRow, SettingsGroup } from './ui';

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const linkedDate = (at: number) => dateTimeFormat({ dateStyle: 'medium', timeStyle: 'short' }).format(at);

const ADDRESS_LABELS: Record<WebAddress['kind'], string> = { serve: 'Tailscale address', network: 'Network address', local: 'Local address' };
function addressHelp(address: WebAddress): string {
  if (address.kind === 'serve') return 'Encrypted, for devices on your tailnet.';
  if (address.kind === 'network') return `${address.interface ? `On ${address.interface}. ` : ''}Plain HTTP: use it only on a network you trust.`;
  return 'Only this machine can open it. Run tailscale serve for its port, or set SPILLWAY_WEB_HOST, to reach it from others.';
}

/** The shown instance's web address and access token, and the Spillways linked to it. */
export function WebAccessSettings(props: { name: string }) {
  const [access, { mutate }] = createResource(() => window.api.webAccess());
  const [revealed, setRevealed] = createSignal(false);
  const [rotating, setRotating] = createSignal(false);
  const [removing, setRemoving] = createSignal<WebLinkInfo | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const action = async (work: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await work(); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); setRotating(false); setRemoving(null); }
  };
  const rotate = () => action(async () => {
    const next: WebAccess = await window.api.rotateWebToken();
    mutate(next);
    if (!window.api.isWeb) return;
    // Rotation ended this browser's session too.
    await signIn({ token: next.token });
    location.reload();
  });
  const remove = (link: WebLinkInfo) => action(async () => { mutate(await window.api.removeWebLink(link.id)); });

  return <>
    <Show when={access.error}><Notice tone="error" role="alert">{`Couldn't read ${props.name}'s web access: ${errorText(access.error)}. If it runs an older version, update it.`}</Notice></Show>
    <Show when={!access.error && access()}>{(current) => <>
      <SettingsGroup title={`Web access to ${props.name}`}>
        <For each={current().addresses}>{(address) => (
          <SettingRow label={ADDRESS_LABELS[address.kind]} help={addressHelp(address)}>
            <code>{address.url}</code>
            <CopyButton value={address.url} what="address" chip />
          </SettingRow>
        )}</For>
        <SettingRow label="Access token" help="Signs in a browser or links another Spillway. Anyone with it controls this instance.">
          <input class="input origin-field" aria-label="Access token" type={revealed() ? 'text' : 'password'} autocomplete="off" readOnly value={current().token} onFocus={(e) => e.currentTarget.select()} />
          <button type="button" class="btn" onClick={() => setRevealed(!revealed())}>{revealed() ? 'Hide' : 'Reveal'}</button>
          <CopyButton value={current().token} what="access token" />
          <button type="button" class="btn" disabled={busy()} onClick={() => setRotating(true)}>Rotate</button>
        </SettingRow>
        <Show when={error()}><Notice tone="error" role="alert">{error()}</Notice></Show>
      </SettingsGroup>
      <Show when={current().links.length > 0}>
        <SettingsGroup title={`Linked to ${props.name}`}>
          <For each={current().links}>{(link) => (
            <SettingRow label={link.name} help={`Linked ${linkedDate(link.linkedAt)}. Stays linked when the access token is rotated.`}>
              <button type="button" class="btn danger" disabled={busy()} onClick={() => setRemoving(link)}>Remove</button>
            </SettingRow>
          )}</For>
        </SettingsGroup>
      </Show>
    </>}</Show>
    <Show when={rotating()}>
      <Dialog title="Rotate the access token?" onClose={() => setRotating(false)} actions={<>
        <button type="button" class="btn" onClick={() => setRotating(false)}>Cancel</button>
        <button type="button" class="btn primary" disabled={busy()} onClick={() => void rotate()}>Rotate</button>
      </>}><p class="secondary">Browsers signed in elsewhere are signed out. Spillways listed under “Linked to {props.name}” stay linked; any other needs the new token.</p></Dialog>
    </Show>
    <Show when={removing()}>{(link) => (
      <Dialog title={`Remove ${link().name}?`} onClose={() => setRemoving(null)} actions={<>
        <button type="button" class="btn" onClick={() => setRemoving(null)}>Cancel</button>
        <button type="button" class="btn danger" disabled={busy()} onClick={() => void remove(link())}>Remove</button>
      </>}><p class="secondary">It loses access to {props.name} until it is linked again with the access token.</p></Dialog>
    )}</Show>
  </>;
}
