import { createResource, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import { remoteAddressText } from '@shared/remoteInstances';
import { dateTimeFormat } from '@shared/timeFormat';
import { LOGIN_CODE_TTL_MINUTES, webLoginUrl, type WebAccess, type WebAddress, type WebLinkInfo } from '@shared/webAccess';
import { activeInstance } from '../lib/instances';
import { signIn } from '../lib/webApi';
import { settings } from '../store';
import { errorText } from './InstanceDialogs';
import { QrImage } from './QrImage';
import { CopyButton, Dialog, ExpandRow, Notice, Select, SettingRow } from './ui';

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

type Access = ReturnType<typeof createWebAccess>;

/** The shown instance's web address and access token, and the Spillways linked to it. */
export function createWebAccess(name: () => string) {
  // Main restarts its web server on these settings; headless ignores them.
  const [access, { mutate, refetch }] = createResource(() => ({ ...settings().webAccess }), () => window.api.webAccess());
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
      setBusy(false);
      if (changedWhileBusy) { changedWhileBusy = false; void refetch(); }
    }
  };
  return {
    name, busy, error,
    /** Null while it isn't serving, or couldn't be read. */
    current: () => (access.error ? null : access() ?? null),
    readError: (): unknown => access.error,
    rotate: () => action(async () => {
      const next: WebAccess = await window.api.rotateWebToken();
      mutate(next);
      if (!window.api.isWeb || activeInstance()) return;
      // Rotation ended this browser's session too.
      await signIn({ token: next.token });
      location.reload();
    }),
    remove: (link: WebLinkInfo) => action(async () => { mutate(await window.api.removeWebLink(link.id)); }),
  };
}

/** Why others can't reach the shown instance. */
export function WebAccessNotices(props: { access: Access }) {
  return <>
    <Show when={props.access.readError()}>{(reason) => <Notice tone="error" role="alert">{`Couldn't read ${props.access.name()}'s web access: ${errorText(reason())}. If it runs an older version, update it.`}</Notice>}</Show>
    <Show when={props.access.current()?.error}>{(reason) => <Notice tone="error" role="alert">{`Not reachable from other computers: ${reason()}`}</Notice>}</Show>
    <Show when={props.access.current()?.lanError}>{(reason) => <Notice tone="error" role="alert">{`Local network: ${reason()}`}</Notice>}</Show>
    <Show when={props.access.error()}><Notice tone="error" role="alert">{props.access.error()}</Notice></Show>
  </>;
}

/** Offers a sign-in link, unless the shown instance withholds its token. */
export function SignInLinkRow(props: { access: Access }) {
  const [open, setOpen] = createSignal(false);
  const addresses = () => (props.access.current()?.token ? props.access.current()!.addresses : []);
  return <>
    <Show when={addresses().length > 0}>
      <SettingRow label={`Sign in to ${props.access.name()} from elsewhere`} help="A one-time link or QR code, for a phone's browser or for linking a computer that isn't found.">
        <button type="button" class="btn" onClick={() => setOpen(true)}>Show link…</button>
      </SettingRow>
    </Show>
    <Show when={open()}><SignInLinkDialog name={props.access.name()} addresses={addresses()} onClose={() => setOpen(false)} /></Show>
  </>;
}

const addressText = (address: WebAddress) => `${address.url.replace(/^https?:\/\//, '')}${address.interface ? ` (${address.interface})` : ''}`;

function SignInLinkDialog(props: { name: string; addresses: WebAddress[]; onClose: () => void }) {
  const [invite] = createResource(() => window.api.webInvite());
  // Best first.
  const [url, setUrl] = createSignal(untrack(() => props.addresses[0]!.url));
  const link = () => {
    const code = invite.error ? undefined : invite()?.code;
    const address = props.addresses.find((a) => a.url === url()) ?? props.addresses[0];
    return code && address ? webLoginUrl(address, code) : null;
  };
  const failure = () => {
    if (invite.error) return errorText(invite.error);
    return !invite.loading && invite() === null ? 'Web access is off there' : null;
  };
  return (
    <Dialog class="qr-dialog" title={`Sign-in link for ${props.name}`} onClose={props.onClose} actions={<>
      <Show when={link()}>{(value) => <CopyButton value={value()} what="sign-in link" />}</Show>
      <button type="button" class="btn" onClick={() => props.onClose()}>Done</button>
    </>}>
      <p>To link another computer, copy this link and paste it into Settings → Instances there. To sign in from a phone's browser, scan the code. It works once, within {LOGIN_CODE_TTL_MINUTES} minutes.</p>
      <Show when={props.addresses.length > 1}>
        <div class="form">
          <div class="form-field">
            <span>Address</span>
            <Select label="Address" value={url()} options={props.addresses.map((a) => ({ value: a.url, label: addressText(a), title: addressHelp(a) }))} onChange={setUrl} />
          </div>
        </div>
      </Show>
      <Show when={link()}>{(value) => <QrImage value={value()} label="Sign-in link QR code" />}</Show>
      <Show when={failure()}>{(reason) => <Notice tone="error" role="alert">{reason()}</Notice>}</Show>
    </Dialog>
  );
}

function AddressRow(props: { address: WebAddress }) {
  return (
    <SettingRow label={ADDRESS_LABELS[props.address.kind]} help={addressHelp(props.address)}>
      <code>{props.address.url}</code>
      <CopyButton value={remoteAddressText(props.address)} what="address" chip />
    </SettingRow>
  );
}

/** The best address, with the rest behind a button. */
export function WebAddressRows(props: { access: Access }) {
  const others = () => props.access.current()?.addresses.slice(1) ?? [];
  return <>
    <Show when={props.access.current()?.addresses[0]}>{(best) => <AddressRow address={best()} />}</Show>
    <Show when={others().length > 0}>
      <ExpandRow stateKey="instances.addresses" label="Other addresses" help="On its other networks." action={`${others().length} more`}>
        <For each={others()}>{(address) => <AddressRow address={address} />}</For>
      </ExpandRow>
    </Show>
  </>;
}

export function TokenRow(props: { access: Access }) {
  const [revealed, setRevealed] = createSignal(false);
  const [rotating, setRotating] = createSignal(false);
  return <>
    <Show when={props.access.current()}>{(current) => (
      <SettingRow label="Access token" help={current().token ? 'Signs in a browser or links another Spillway. Anyone with it controls this instance.'
        : `Not shown here. For it or a sign-in link, open ${props.access.name()}'s own page, or run spillway-headless --login-url there if it is headless.`}>
        <Show when={current().token}>
          <input class="input origin-field" aria-label="Access token" type={revealed() ? 'text' : 'password'} autocomplete="off" readOnly value={current().token} onFocus={(e) => e.currentTarget.select()} />
          <button type="button" class="btn" onClick={() => setRevealed(!revealed())}>{revealed() ? 'Hide' : 'Reveal'}</button>
          <CopyButton value={current().token} what="access token" />
        </Show>
        <button type="button" class="btn" disabled={props.access.busy()} onClick={() => setRotating(true)}>Rotate</button>
      </SettingRow>
    )}</Show>
    <Show when={rotating()}>
      <Dialog title="Rotate the access token?" onClose={() => setRotating(false)} actions={<>
        <button type="button" class="btn" onClick={() => setRotating(false)}>Cancel</button>
        <button type="button" class="btn primary" disabled={props.access.busy()} onClick={() => void props.access.rotate().then(() => setRotating(false))}>Rotate</button>
      </>}><p class="secondary">Browsers signed in elsewhere are signed out. Computers listed as able to control {props.access.name()} stay linked; any other needs the new token.</p></Dialog>
    </Show>
  </>;
}

/** The Spillways holding their own credential for the shown one. */
export function LinkedToRows(props: { access: Access }) {
  const [removing, setRemoving] = createSignal<WebLinkInfo | null>(null);
  return <>
    <For each={props.access.current()?.links ?? []}>{(link) => (
      <SettingRow label={link.name} help={`Can control ${props.access.name()} since ${linkedDate(link.linkedAt)}, even after the access token is rotated.`}>
        <button type="button" class="btn danger" disabled={props.access.busy()} onClick={() => setRemoving(link)}>Remove access</button>
      </SettingRow>
    )}</For>
    <Show when={removing()}>{(link) => (
      <Dialog title={`Remove ${link().name}'s access?`} onClose={() => setRemoving(null)} actions={<>
        <button type="button" class="btn" onClick={() => setRemoving(null)}>Cancel</button>
        <button type="button" class="btn danger" disabled={props.access.busy()} onClick={() => void props.access.remove(link()).then(() => setRemoving(null))}>Remove access</button>
      </>}><p class="secondary">It can't control {props.access.name()} until it is linked again.</p></Dialog>
    )}</Show>
  </>;
}
