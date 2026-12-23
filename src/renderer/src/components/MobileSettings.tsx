import QrCode from 'lucide-solid/icons/qr-code';
import { createEffect, createMemo, createResource, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import { MOBILE_TAILSCALE_PORT, mobilePairingUrl, type MobilePairingCode, type MobileTransport } from '@shared/mobileCompanion';
import { DEFAULT_ACTIVITY_RELAY_URL, normalizeActivityRelayUrl } from '@shared/mobileQuotaActivity';
import { dateTimeFormat } from '@shared/timeFormat';
import { lanFirewallSummary, privateBlocked, type LanFirewallSummary } from '../lib/lanFirewall';
import { settings, updateSettings } from '../store';
import { QrImage } from './QrImage';
import { Dialog, Notice, SettingRow, SettingsGroup } from './ui';

const SAMPLE_LEFT = 72;
const STATUS_REFRESH_MS = 2_000;
const pairedDate = (date: number) => dateTimeFormat({ dateStyle: 'medium', timeStyle: 'medium' }).format(date);
const transportLabel: Record<MobileTransport, string> = { tailcat: 'Tailcat', tailscale: 'Tailscale', simulator: 'Simulator' };
const lanStateLabel: Record<LanFirewallSummary['state'], string> = { on: 'On', blocked: 'Blocked', checking: 'Checking…' };

export function MobileSettings() {
  const [status, { mutate, refetch }] = createResource(() => window.api.mobileStatus());
  const [detectedAddress] = createResource(() => status()?.url, () => window.api.mobileTailscaleAddress());
  const [qr, setQr] = createSignal<MobilePairingCode>();
  const [editedAddress, setEditedAddress] = createSignal<string>();
  const address = () => editedAddress() ?? detectedAddress() ?? '';
  const savedRelayUrl = () => settings().mobile.activityRelayUrl;
  const [editedRelayUrl, setEditedRelayUrl] = createSignal<string>();
  const relayUrl = () => editedRelayUrl() ?? savedRelayUrl();
  const relayDirty = () => editedRelayUrl() !== undefined && editedRelayUrl()!.trim() !== savedRelayUrl();
  const firewall = createMemo(() => {
    const lan = status()?.lan;
    return lan ? lanFirewallSummary(lan.firewall, lan.firewallError, window.api.platform === 'win32') : null;
  });
  const [busy, setBusy] = createSignal(false);
  const [message, setMessage] = createSignal<{ error: boolean; text: string }>();
  onMount(() => {
    const timer = setInterval(() => { if (!busy()) void refetch(); }, STATUS_REFRESH_MS);
    onCleanup(() => clearInterval(timer));
  });
  createEffect(() => {
    const open = qr();
    if (open && status()?.phones.some((phone) => phone.id === open.deviceId)) {
      setQr(undefined);
      setMessage({ error: false, text: 'iPhone paired.' });
    }
  });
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
  const revoke = (id: string | null) => void run(async () => { mutate(await window.api.mobileRevokePhone(id)); });
  const saveRelayUrl = (raw: string) => void run(async () => {
    const trimmed = raw.trim();
    const next = trimmed ? normalizeActivityRelayUrl(trimmed) : DEFAULT_ACTIVITY_RELAY_URL;
    if (!next) throw new Error(`Enter an HTTPS relay URL (for example, ${DEFAULT_ACTIVITY_RELAY_URL}).`);
    await updateSettings((draft) => void (draft.mobile.activityRelayUrl = next));
    setEditedRelayUrl(undefined);
    setMessage({ error: false, text: next === DEFAULT_ACTIVITY_RELAY_URL ? 'Live Activity relay URL reset to default.' : 'Live Activity relay URL saved.' });
  });

  return (
    <>
      <SettingsGroup title="iPhone companion">
        <SettingRow label="Mobile access" help={status()?.url ? 'Disabling access revokes all paired phones and pairing codes.' : 'Share quota and Activity Overview with your iPhone.'}>
          <button type="button" class="btn" disabled={busy() || status.loading} onClick={() => void run(async () => {
            mutate(await window.api.mobileEnable(!status()?.url));
          })}>{status()?.url ? 'Disable' : 'Enable'}</button>
        </SettingRow>
        <Show when={!status()?.url && !status.loading}>
          <div class="mobile-example">
            <span class="badge compact">Example</span>
            <span>5-hour quota left</span>
            <meter class="capture-meter" aria-label="Example quota left" value={SAMPLE_LEFT} max={100} />
            <strong>{SAMPLE_LEFT}%</strong>
          </div>
        </Show>
      </SettingsGroup>
      <SettingsGroup title="Live Activity">
        <SettingRow label="Live Activity relay URL" help={`HTTPS endpoint that signs Apple Push updates for iPhone Live Activities. Defaults to ${DEFAULT_ACTIVITY_RELAY_URL}.`}>
          <input class="input origin-field" type="url" aria-label="Live Activity relay URL" placeholder={DEFAULT_ACTIVITY_RELAY_URL}
            value={relayUrl()} onInput={(event) => setEditedRelayUrl(event.currentTarget.value)} />
          <button type="button" class="btn" disabled={busy() || !relayDirty()} onClick={() => saveRelayUrl(relayUrl())}>Save</button>
          <Show when={savedRelayUrl() !== DEFAULT_ACTIVITY_RELAY_URL}>
            <button type="button" class="btn ghost" disabled={busy()} onClick={() => saveRelayUrl('')}>Reset</button>
          </Show>
        </SettingRow>
      </SettingsGroup>
      <Show when={status()?.url}>{(url) => (
        <SettingsGroup title="Connections">
          <SettingRow label="Local network" help={status()?.lanError ?? firewall()?.help ?? (status()?.lan?.discoverable === false
            ? 'iPhones on this network reach Spillway at its saved addresses. Network discovery is unavailable.'
            : 'iPhones on this network connect directly, and use Tailcat or Tailscale elsewhere.')}>
            <span class="secondary" role="status">{firewall() ? lanStateLabel[firewall()!.state] : 'Off'}</span>
            <Show when={firewall()?.canAllow}>
              <button type="button" class="btn" disabled={busy()} onClick={() => void run(async () => {
                const next = await window.api.mobileAllowLanFirewall();
                mutate(next);
                // A block rule (such as a declined Windows prompt) outranks the new allow rules.
                const after = next.lan?.firewall;
                if (!after) throw new Error(next.lan?.firewallError ?? next.lanError ?? "Spillway couldn't check Windows Firewall.");
                if (privateBlocked(after)) {
                  throw new Error('Windows Firewall still blocks Spillway on private networks. Check its rules for spillway-tailcat.');
                }
                setMessage({ error: false, text: 'Windows Firewall now lets iPhones reach Spillway on private networks.' });
              })}>Allow in Windows Firewall</button>
            </Show>
          </SettingRow>
          <SettingRow label="Tailcat" help={status()?.tailcatError ?? 'Pair without installing Tailscale or signing in.'}>
            <Show when={status()?.tailcatReady} fallback={
              <button type="button" class="btn" disabled={busy() || status()?.tailcatStarting} onClick={() => void run(async () => {
                mutate(await window.api.mobileRetryTailcat());
              })}>{status()?.tailcatStarting ? 'Starting Tailcat…' : 'Start Tailcat'}</button>
            }>
              <button type="button" class="btn" disabled={busy()} onClick={() => void run(async () => {
                setQr(await window.api.mobilePairingCode('tailcat'));
              })}>Show Tailcat QR code</button>
            </Show>
          </SettingRow>
          <SettingRow label="Tailscale" help="Connect both devices to your tailnet. Run the Serve command to make Spillway reachable.">
            <button type="button" class="btn" disabled={busy()} onClick={() => void run(async () => {
              await window.api.copyText(`tailscale serve --bg --https=${MOBILE_TAILSCALE_PORT} ${url()}`);
              setMessage({ error: false, text: 'Tailscale Serve command copied.' });
            })}>Copy Serve command</button>
          </SettingRow>
          <SettingRow label="Tailscale HTTPS address">
            <input class="input origin-field" type="url" aria-label="Tailscale HTTPS address" placeholder={`https://machine.tailnet.ts.net:${MOBILE_TAILSCALE_PORT}`} value={address()} onInput={(event) => setEditedAddress(event.currentTarget.value)} />
            <button type="button" class="btn icon-btn" title="Show Tailscale QR code" aria-label="Show Tailscale QR code" disabled={busy() || !address().trim()} onClick={() => void run(async () => {
              setQr(await window.api.mobilePairingCode('tailscale', address().trim()));
            })}><QrCode size="1em" aria-hidden="true" /></button>
          </SettingRow>
          <Show when={status()?.simulatorPairing}>{(code) => (
            <SettingRow label="iPhone Simulator" help="Connect to this demo desktop on the same Mac.">
              <button type="button" class="btn" disabled={busy()} onClick={() => void run(() => copy(code()))}>Copy simulator code</button>
            </SettingRow>
          )}</Show>
          <For each={status()?.phones}>{(phone) => (
            <SettingRow label={phone.transport === 'simulator' ? 'Paired iPhone Simulator' : 'Paired iPhone'} help={`${transportLabel[phone.transport]} · ${pairedDate(phone.pairedAt)}`}>
              <button type="button" class="btn" disabled={busy()} onClick={() => revoke(phone.id)} aria-label={`Revoke iPhone paired at ${pairedDate(phone.pairedAt)}`}>Revoke</button>
            </SettingRow>
          )}</For>
          <Show when={status()?.legacyAccess}>
            <SettingRow label="Older pairings" help="These phones share one key. Revoke it to disconnect them all.">
              <button type="button" class="btn" disabled={busy()} onClick={() => revoke(null)}>Revoke older pairings</button>
            </SettingRow>
          </Show>
        </SettingsGroup>
      )}</Show>
      <Show when={qr()}>{(pending) => (
        <Dialog class="qr-dialog" title="Pair Spillway on iPhone" onClose={() => setQr(undefined)} actions={<>
          <button type="button" class="btn" disabled={busy()} onClick={() => void run(() => copy(pending().code))}>Copy code</button>
          <button type="button" class="btn" onClick={() => setQr(undefined)}>Done</button>
        </>}>
          <p>Point your iPhone Camera at this QR code, or open Settings → Scan QR code in Spillway on iPhone. Older iPhone builds can use Copy code.</p>
          <QrImage value={mobilePairingUrl(pending().code)} label="Spillway pairing QR code" />
          <Show when={message()}>{(notice) => <Notice tone={notice().error ? 'error' : 'info'}>{notice().text}</Notice>}</Show>
        </Dialog>
      )}</Show>
      <Show when={!qr() && message()}>{(notice) => <Notice tone={notice().error ? 'error' : 'info'}>{notice().text}</Notice>}</Show>
    </>
  );
}
