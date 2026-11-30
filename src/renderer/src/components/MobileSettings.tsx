import { createResource, createSignal, Show } from 'solid-js';
import { Notice, SettingRow, SettingsGroup } from './ui';

export function MobileSettings() {
  const [status, { mutate }] = createResource(() => window.api.mobileStatus());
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
        <SettingRow label="Tailscale" help="With both devices on your tailnet, run the command below and enter the HTTPS address it prints.">
          <button type="button" class="btn" disabled={busy()} onClick={() => void run(async () => {
            await window.api.copyText(`tailscale serve --bg --https=8443 ${url()}`);
            setMessage({ error: false, text: 'Tailscale Serve command copied.' });
          })}>Copy Serve command</button>
        </SettingRow>
        <SettingRow label="Tailscale HTTPS address" stacked>
          <input type="url" aria-label="Tailscale HTTPS address" placeholder="https://machine.tailnet.ts.net:8443" value={address()} onInput={(event) => setAddress(event.currentTarget.value)} />
          <button type="button" class="btn" disabled={busy() || !address().trim()} onClick={() => void run(async () => {
            await copy(await window.api.mobileTailscalePairing(address().trim()));
          })}>Copy Tailscale code</button>
        </SettingRow>
        <Show when={status()?.simulatorPairing}>{(code) => (
          <SettingRow label="iPhone Simulator" help="Connect to this demo desktop on the same Mac.">
            <button type="button" class="btn" disabled={busy()} onClick={() => void run(() => copy(code()))}>Copy simulator code</button>
          </SettingRow>
        )}</Show>
      </>}</Show>
      <Show when={message()}>{(notice) => <Notice tone={notice().error ? 'error' : 'info'}>{notice().text}</Notice>}</Show>
    </SettingsGroup>
  );
}
