import { createResource, createSignal, onCleanup, onMount, Show } from 'solid-js';
import { MobilePairingQr } from './MobilePairingQr';
import { Dialog, Notice, SettingRow, SettingsGroup } from './ui';

export function MobileSettings() {
  const [status, { mutate, refetch }] = createResource(() => window.api.mobileStatus());
  const STATUS_REFRESH_MS = 2_000;
  onMount(() => {
    const timer = setInterval(() => { if (!busy()) void refetch(); }, STATUS_REFRESH_MS);
    onCleanup(() => clearInterval(timer));
  });
  const [qr, setQr] = createSignal('');
  const [address, setAddress] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [message, setMessage] = createSignal<{ error: boolean; text: string }>();
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setMessage(undefined);
    try { await action(); }
    catch (error) { setMessage({ error: true, text: error instanceof Error ? error.message : String(error) }); }
    finally { setBusy(false); }
  };
  const copy = async (code: string) => {
    await window.api.copyText(code);
    setQr('');
    setMessage({ error: false, text: 'Pairing code copied. Paste it into Spillway on iPhone.' });
  };

  return (
    <SettingsGroup title="iPhone companion">
      <SettingRow label="Mobile access" help={status()?.url ? 'Disabling access revokes existing pairing codes.' : 'Share quota and Activity Overview with your iPhone.'}>
        <button type="button" class="btn" disabled={busy() || status.loading} onClick={() => void run(async () => {
          mutate(await window.api.mobileEnable(!status()?.url));
        })}>{status()?.url ? 'Disable' : 'Enable'}</button>
      </SettingRow>
      <Show when={status()?.url}>{(url) => <>
        <SettingRow label="Tailcat" help={status()?.tailcatError ?? 'Pair without installing Tailscale or signing in.'}>
          <Show when={status()?.tailcatPairing} fallback={
            <button type="button" class="btn" disabled={busy() || status()?.tailcatStarting} onClick={() => void run(async () => {
              mutate(await window.api.mobileRetryTailcat());
            })}>{status()?.tailcatStarting ? 'Starting Tailcat…' : 'Start Tailcat'}</button>
          }>
            {(code) => <button type="button" class="btn" disabled={busy()} onClick={() => setQr(code())}>Show Tailcat QR code</button>}
          </Show>
        </SettingRow>
        <SettingRow label="Tailscale" help="With both devices on your tailnet, run the command below and enter the HTTPS address it prints.">
          <button type="button" class="btn" disabled={busy()} onClick={() => void run(async () => {
            await window.api.copyText(`tailscale serve --bg --https=8443 ${url()}`);
            setMessage({ error: false, text: 'Tailscale Serve command copied.' });
          })}>Copy Serve command</button>
        </SettingRow>
        <SettingRow label="Tailscale HTTPS address" stacked>
          <input type="url" aria-label="Tailscale HTTPS address" placeholder="https://machine.tailnet.ts.net:8443" value={address()} onInput={(event) => setAddress(event.currentTarget.value)} />
          <button type="button" class="btn" disabled={busy() || !address().trim()} onClick={() => void run(async () => {
            setQr(await window.api.mobileTailscalePairing(address().trim()));
          })}>Show Tailscale QR code</button>
        </SettingRow>
        <Show when={status()?.simulatorPairing}>{(code) => (
          <SettingRow label="iPhone Simulator" help="Connect to this demo desktop on the same Mac.">
            <button type="button" class="btn" disabled={busy()} onClick={() => void run(() => copy(code()))}>Copy simulator code</button>
          </SettingRow>
        )}</Show>
      </>}</Show>
      <Show when={qr()}>{(code) => (
        <Dialog title="Pair Spillway on iPhone" onClose={() => setQr('')} actions={<>
          <button type="button" class="btn" disabled={busy()} onClick={() => void run(() => copy(code()))}>Copy code</button>
          <button type="button" class="btn" onClick={() => setQr('')}>Done</button>
        </>}>
          <p>On iPhone, open Spillway → Settings → Scan QR code.</p>
          <MobilePairingQr code={code()} />
        </Dialog>
      )}</Show>
      <Show when={message()}>{(notice) => <Notice tone={notice().error ? 'error' : 'info'}>{notice().text}</Notice>}</Show>
    </SettingsGroup>
  );
}
