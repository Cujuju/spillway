import { createSignal, For, Show } from 'solid-js';
import { connectsAnew, normalizeRemoteUrl, REMOTE_LABEL_MAX, type RemoteInstanceDraft, type RemoteInstanceInfo } from '@shared/remoteInstances';
import { activeInstance, CONNECTION_LABELS, instances, instancesSupported, LOCAL_INSTANCE_LABEL, showInstance } from '../lib/instances';
import { settings, updateSettings } from '../store';
import { Dialog, SettingRow, SettingsGroup, Toggle } from './ui';
import { WebAccessSettings } from './WebAccessSettings';

// Saved tokens never return to the renderer; the placeholder marks one saved.
const SAVED_TOKEN_PLACEHOLDER = '••••••••';
const EMPTY_DRAFT: RemoteInstanceDraft = { id: null, label: '', url: '', token: '' };
const NOT_LINKED_MESSAGE = 'Instance saved, but not linked yet. It links when it next connects; until then, rotating its access token disconnects it. Select Link all afterwards to link it to the others.';
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Settings → Instances: the instances linked to this app, and how others reach the shown one. */
export function InstancesSettings() {
  return <>
    <Show when={instancesSupported()}><LinkedInstances /></Show>
    <Show when={instancesSupported() && !activeInstance()}><ThisComputer /></Show>
    <WebAccessSettings name={activeInstance()?.label ?? 'this Spillway'} />
  </>;
}

/** Whether other Spillways can control this computer. Only changed here: turning it off from afar couldn't be undone from afar. */
function ThisComputer() {
  const web = () => settings().webAccess;
  return (
    <SettingsGroup title="This computer">
      <SettingRow label="Let other Spillways control this computer" help="Serves this Spillway to linked computers and signed-in browsers, over Tailscale only. A linked computer can change everything here, accounts included.">
        <Toggle value={web().enabled} onChange={(v) => void updateSettings((d) => void (d.webAccess.enabled = v))} />
      </SettingRow>
      <Show when={web().enabled}>
        <SettingRow label="Also on the local network" help="For computers without Tailscale. Plain HTTP: use it only on a network you trust.">
          <Toggle value={web().lan} onChange={(v) => void updateSettings((d) => void (d.webAccess.lan = v))} />
        </SettingRow>
      </Show>
    </SettingsGroup>
  );
}

/** Links other Spillways serving their web UI, and chooses which one this window shows. */
function LinkedInstances() {
  const [draft, setDraft] = createSignal<RemoteInstanceDraft | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [message, setMessage] = createSignal(''), [error, setError] = createSignal('');
  const [removing, setRemoving] = createSignal<RemoteInstanceInfo | null>(null);
  const [savedId, setSavedId] = createSignal<string | null>(null);
  const [link, setLink] = createSignal('');
  const [problems, setProblems] = createSignal<string[]>([]);
  const awaitingLink = () => instances().instances.some((i) => i.id === savedId() && !i.linked);
  const action = async (work: () => Promise<void>) => {
    setBusy(true); setError(''); setMessage(''); setSavedId(null); setProblems([]);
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
    const before = instances().instances.find((i) => i.id === d.id);
    const { instances: saved } = await window.api.saveRemoteInstance(d);
    setDraft(null);
    const instance = d.id ? saved.find((i) => i.id === d.id) : saved.findLast((i) => i.url === normalizeRemoteUrl(d.url));
    if (!instance?.linked) return void setSavedId(instance?.id ?? null);
    if (!connectsAnew(d, before)) return void setMessage('Instance saved.');
    setProblems(await window.api.introduceInstances(instance.id));
    setMessage('Instance linked.');
  });
  const linkInstance = (pasted: string) => action(async () => {
    const result = await window.api.linkInstance(pasted);
    setLink('');
    setProblems(result.problems);
    setMessage(`${result.label} linked.`);
  });
  const linkAll = () => action(async () => {
    const failed = await window.api.introduceInstances(null);
    setProblems(failed);
    if (failed.length === 0) setMessage('Every instance is linked to the others.');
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
      <SettingRow label="Link another Spillway" help="Paste a sign-in link: Settings → Instances there shows one, or run spillway-headless --login-url. It also gets linked to the other instances here.">
        <input class="input origin-field" aria-label="Sign-in link" type="password" autocomplete="off" value={link()} onInput={(e) => setLink(e.currentTarget.value)} />
        <button class="btn primary" disabled={busy() || !link().trim()} onClick={() => void linkInstance(link())}>Link</button>
      </SettingRow>
      <SettingRow label="Link with an access token" help="By address, when you can't get a sign-in link.">
        <button class="btn" disabled={busy() || draft() !== null} onClick={() => edit(null)}>Add</button>
      </SettingRow>
      <Show when={instances().instances.length > 0}>
        <SettingRow label="Link every instance to the others" help="So any of these computers can control all of them. Turn on “Let other Spillways control this computer” on each one first.">
          <button class="btn" disabled={busy()} onClick={() => void linkAll()}>Link all</button>
        </SettingRow>
      </Show>
      <Show when={message()}><p class="notice info" role="status">{message()}</p></Show>
      <For each={problems()}>{(problem) => <p class="notice error" role="alert">{problem}</p>}</For>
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
