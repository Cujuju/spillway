import { createSignal, For, Show } from 'solid-js';
import { REMOTE_LABEL_MAX, type RemoteInstanceDraft, type RemoteInstanceInfo } from '@shared/remoteInstances';
import { activeInstance, CONNECTION_LABELS, instances, instancesSupported, LOCAL_INSTANCE_LABEL, showInstance } from '../lib/instances';
import { Dialog, SettingRow, SettingsGroup } from './ui';
import { WebAccessSettings } from './WebAccessSettings';

// Saved tokens never return to the renderer; the placeholder marks one saved.
const SAVED_TOKEN_PLACEHOLDER = '••••••••';
const EMPTY_DRAFT: RemoteInstanceDraft = { id: null, label: '', url: '', token: '' };
const NOT_LINKED_MESSAGE = 'Instance saved, but not linked yet. It links when it next connects; until then, rotating its access token disconnects it.';
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Settings → Instances: how to reach the shown instance and, in the desktop app, the instances linked to it. */
export function InstancesSettings() {
  return <>
    <Show when={instancesSupported()}><LinkedInstances /></Show>
    <Show when={window.api.isWeb || activeInstance()}><WebAccessSettings name={activeInstance()?.label ?? 'this Spillway'} /></Show>
  </>;
}

/** Links other Spillways serving their web UI, and chooses which one this window shows. */
function LinkedInstances() {
  const [draft, setDraft] = createSignal<RemoteInstanceDraft | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [message, setMessage] = createSignal(''), [error, setError] = createSignal('');
  const [removing, setRemoving] = createSignal<RemoteInstanceInfo | null>(null);
  const [savedId, setSavedId] = createSignal<string | null>(null);
  const awaitingLink = () => instances().instances.some((i) => i.id === savedId() && !i.linked);
  const action = async (work: () => Promise<void>) => {
    setBusy(true); setError(''); setMessage(''); setSavedId(null);
    try { await work(); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  };
  const update = <K extends keyof RemoteInstanceDraft>(key: K, value: RemoteInstanceDraft[K]) => setDraft((d) => d && { ...d, [key]: value });
  const edit = (i: RemoteInstanceInfo | null) => {
    setMessage(''); setError('');
    setDraft(i ? { id: i.id, label: i.label, url: i.url, token: '' } : { ...EMPTY_DRAFT });
  };
  const test = (d: RemoteInstanceDraft) => action(async () => {
    const result = await window.api.testRemoteInstance(d);
    if (result.connection === 'online') setMessage(result.message);
    else setError(result.message);
  });
  const save = (d: RemoteInstanceDraft) => action(async () => {
    const { instances: saved } = await window.api.saveRemoteInstance(d);
    setDraft(null);
    const instance = d.id ? saved.find((i) => i.id === d.id) : saved.at(-1);
    if (instance?.linked) setMessage(d.id ? 'Instance saved.' : 'Instance linked.');
    else setSavedId(instance?.id ?? null);
  });
  const remove = (i: RemoteInstanceInfo) => action(async () => {
    await window.api.removeRemoteInstance(i.id);
    setRemoving(null);
  });
  const shownId = () => instances().activeId;
  const showButton = (id: string | null) => (
    <button class="btn" disabled={busy() || shownId() === id} onClick={() => void action(() => showInstance(id))}>
      {shownId() === id ? 'Shown' : 'Show'}
    </button>
  );
  return <>
    <SettingsGroup title="Instances">
      <SettingRow label={LOCAL_INSTANCE_LABEL} help="This computer's proxy, accounts and activity.">{showButton(null)}</SettingRow>
      <For each={instances().instances}>{(i) => (
        <SettingRow label={i.label} help={`${i.url} · ${CONNECTION_LABELS[i.connection]}${i.error ? `: ${i.error}` : ''}${i.linked ? '' : ' · Not linked yet'}`}>
          {showButton(i.id)}
          <button class="btn" disabled={busy()} onClick={() => edit(i)}>Edit</button>
          <button class="btn danger" disabled={busy()} onClick={() => setRemoving(i)}>Remove</button>
        </SettingRow>
      )}</For>
      <SettingRow label="Link an instance" help="Another Spillway serving its web UI, such as spillway-headless on a server. Its access token stays in this computer's secrets file, never in settings.">
        <button class="btn primary" disabled={busy() || draft() !== null} onClick={() => edit(null)}>Add</button>
      </SettingRow>
      <Show when={message()}><p class="notice info" role="status">{message()}</p></Show>
      <Show when={awaitingLink()}><p class="notice info" role="status">{NOT_LINKED_MESSAGE}</p></Show>
      <Show when={!draft() && error()}><p class="notice error" role="alert">{error()}</p></Show>
    </SettingsGroup>
    <Show when={draft()}>{(d) => (
      <SettingsGroup title={d().id ? `Edit ${instances().instances.find((i) => i.id === d().id)?.label ?? 'instance'}` : 'Add instance'}>
        <SettingRow label="Name">
          <input class="input" aria-label="Instance name" maxLength={REMOTE_LABEL_MAX} value={d().label} onInput={(e) => update('label', e.currentTarget.value)} />
        </SettingRow>
        <SettingRow label="Address" help="Its web UI address, e.g. https://server.tailnet.ts.net or http://100.64.0.2:47331.">
          <input class="input origin-field" aria-label="Instance address" value={d().url} onInput={(e) => update('url', e.currentTarget.value)} />
        </SettingRow>
        <SettingRow label="Access token" help={d().id ? 'Saved; type to replace.' : 'Shown in Settings → Instances on that Spillway, or printed by spillway-headless --print-token. Once linked, it can be rotated without linking again.'}>
          <input class="input" aria-label="Instance access token" type="password" autocomplete="off" placeholder={d().id ? SAVED_TOKEN_PLACEHOLDER : ''} value={d().token} onInput={(e) => update('token', e.currentTarget.value)} />
        </SettingRow>
        <SettingRow label="Apply">
          <button class="btn" disabled={busy()} onClick={() => void test(d())}>Test</button>
          <button class="btn primary" disabled={busy()} onClick={() => void save(d())}>Save</button>
          <button class="btn" disabled={busy()} onClick={() => setDraft(null)}>Cancel</button>
        </SettingRow>
        <Show when={error()}><p class="notice error" role="alert">{error()}</p></Show>
      </SettingsGroup>
    )}</Show>
    <Show when={removing()}>{(i) => (
      <Dialog title={`Remove ${i().label}?`} onClose={() => setRemoving(null)} actions={<>
        <button class="btn" onClick={() => setRemoving(null)}>Cancel</button>
        <button class="btn danger" disabled={busy()} onClick={() => void remove(i())}>Remove</button>
      </>}><p class="secondary">This forgets its address and token here. Nothing changes on that instance.{shownId() === i().id ? ' This window switches back to this Spillway.' : ''}</p></Dialog>
    )}</Show>
  </>;
}
