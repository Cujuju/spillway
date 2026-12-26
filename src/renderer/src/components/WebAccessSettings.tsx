import QrCode from 'lucide-solid/icons/qr-code';
import { createResource, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import { remoteAddressText } from '@shared/remoteInstances';
import { dateTimeFormat } from '@shared/timeFormat';
import { LOGIN_CODE_TTL_MINUTES, webLoginUrl, type WebAccess, type WebAddress, type WebLinkInfo } from '@shared/webAccess';
import { activeInstance } from '../lib/instances';
import { signIn } from '../lib/webApi';
import { settings } from '../store';
import { QrImage } from './QrImage';
import { CopyButton, Dialog, Notice, SettingRow, SettingsGroup } from './ui';

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const linkedDate = (at: number) => dateTimeFormat({ dateStyle: 'medium', timeStyle: 'short' }).format(at);

const ADDRESS_LABELS: Record<WebAddress['kind'], string> = { serve: 'Tailscale address', tailnet: 'Tailscale address', network: 'Network address', local: 'Local address' };
function addressHelp(address: WebAddress): string {
  if (address.kind === 'serve' || address.kind === 'tailnet') return 'Encrypted, for devices on your tailnet.';
  if (address.kind === 'network') {
    const on = address.interface ? `On ${address.interface}. ` : '';
    return address.pin ? `${on}Encrypted. The part after #pin= proves which computer answers, so copy all of it. A browser shows a certificate warning first.`
      : `${on}Not encrypted, so only a browser can use it: other Spillways won’t link to it. To link over the local network, use an https address.`;
  }
  return 'Only this machine can open it. To reach it from others, run tailscale serve for its port, or remove SPILLWAY_DISCOVERABLE=0 if it is set.';
}

/** The shown instance's web address and access token, and the Spillways linked to it. */
export function WebAccessSettings(props: { name: string }) {
  // Main restarts its web server on these settings; headless ignores them.
  const [access, { mutate, refetch }] = createResource(() => ({ ...settings().webAccess }), () => window.api.webAccess());
  const [signInLink, setSignInLink] = createSignal<string | null>(null);
  const [revealed, setRevealed] = createSignal(false);
  const [rotating, setRotating] = createSignal(false);
  const [removing, setRemoving] = createSignal<WebLinkInfo | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  // Rotating signs a browser out until it signs in again, so a change during this page's own action is read after it.
  let changedWhileBusy = false;
  onCleanup(window.api.onWebAccessChanged(() => {
    if (untrack(busy)) changedWhileBusy = true;
    else void refetch();
  }));
  const action = async (work: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await work(); }
    catch (e) { setError(errorText(e)); }
    finally {
      setBusy(false); setRotating(false); setRemoving(null);
      if (changedWhileBusy) { changedWhileBusy = false; void refetch(); }
    }
  };
  const rotate = () => action(async () => {
    const next: WebAccess = await window.api.rotateWebToken();
    mutate(next);
    if (!window.api.isWeb || activeInstance()) return;
    // Rotation ended this browser's session too.
    await signIn({ token: next.token });
    location.reload();
  });
  const showLink = (address: WebAddress) => action(async () => {
    const invite = await window.api.webInvite();
    if (!invite) throw new Error('Web access is off there');
    setSignInLink(webLoginUrl(address, invite.code));
  });
  const remove = (link: WebLinkInfo) => action(async () => { mutate(await window.api.removeWebLink(link.id)); });

  return <>
    <Show when={access.error}><Notice tone="error" role="alert">{`Couldn't read ${props.name}'s web access: ${errorText(access.error)}. If it runs an older version, update it.`}</Notice></Show>
    <Show when={!access.error && access()}>{(current) => <>
      <SettingsGroup title={`Web access to ${props.name}`}>
        <Show when={current().error}>{(reason) => <Notice tone="error" role="alert">{`Not reachable from other computers: ${reason()}`}</Notice>}</Show>
        <Show when={current().lanError}>{(reason) => <Notice tone="error" role="alert">{`Local network: ${reason()}`}</Notice>}</Show>
        <For each={current().addresses}>{(address) => (
          <SettingRow label={ADDRESS_LABELS[address.kind]} help={addressHelp(address)}>
            <code>{address.url}</code>
            <CopyButton value={remoteAddressText(address)} what="address" chip />
            <Show when={current().token}>
              <button type="button" class="btn icon-btn" title="Show sign-in link" aria-label={`Show a sign-in link for ${address.url}`} disabled={busy()} onClick={() => void showLink(address)}>
                <QrCode size="1em" aria-hidden="true" />
              </button>
            </Show>
          </SettingRow>
        )}</For>
        <SettingRow label="Access token" help={current().token ? 'Signs in a browser or links another Spillway. Anyone with it controls this instance.'
          : `Not shown here. For it or a sign-in link, open ${props.name}'s own page, or run spillway-headless --login-url there if it is headless.`}>
          <Show when={current().token}>
            <input class="input origin-field" aria-label="Access token" type={revealed() ? 'text' : 'password'} autocomplete="off" readOnly value={current().token} onFocus={(e) => e.currentTarget.select()} />
            <button type="button" class="btn" onClick={() => setRevealed(!revealed())}>{revealed() ? 'Hide' : 'Reveal'}</button>
            <CopyButton value={current().token} what="access token" />
          </Show>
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
    <Show when={signInLink()}>{(link) => (
      <Dialog class="qr-dialog" title={`Sign-in link for ${props.name}`} onClose={() => setSignInLink(null)} actions={<>
        <CopyButton value={link()} what="sign-in link" />
        <button type="button" class="btn" onClick={() => setSignInLink(null)}>Done</button>
      </>}>
        <p>To link another computer, copy this link and paste it into Settings → Instances there. To sign in from a phone's browser, scan the code. It works once, within {LOGIN_CODE_TTL_MINUTES} minutes.</p>
        <QrImage value={link()} label="Sign-in link QR code" />
      </Dialog>
    )}</Show>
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
      </>}><p class="secondary">It loses access to {props.name} until it is linked again.</p></Dialog>
    )}</Show>
  </>;
}
