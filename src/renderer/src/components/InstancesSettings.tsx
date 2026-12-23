import { createResource, createSignal, For, onCleanup, Show } from 'solid-js';
import { REMOTE_LABEL_MAX, type NearbySpillway, type RemoteInstanceDraft, type RemoteInstanceInfo } from '@shared/remoteInstances';
import { parseWebLoginUrl, webLanId } from '@shared/webAccess';
import { activeInstance, CONNECTION_LABELS, instances, instancesSupported, LOCAL_INSTANCE_LABEL, showInstance } from '../lib/instances';
import { COMPUTERS, lanFirewallSummary, privateBlocked } from '../lib/lanFirewall';
import { settings, updateSettings } from '../store';
import { Dialog, Notice, SettingRow, SettingsGroup, Toggle } from './ui';
import { WebAccessSettings } from './WebAccessSettings';

// Saved tokens never return to the renderer; the placeholder marks one saved.
const SAVED_TOKEN_PLACEHOLDER = '••••••••';
const EMPTY_DRAFT: RemoteInstanceDraft = { id: null, label: '', url: '', token: '' };
const NOT_LINKED_MESSAGE = 'Instance saved, but not linked yet. It links when it next connects; until then, rotating its access token disconnects it. Select Link all afterwards to link it to the others.';
/** How long the first replies to a new search take (browseBurst in mobile/transport/web_discovery.go). */
const SEARCH_MS = 4_000;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Settings → Instances: the instances linked to this app, and how others reach the shown one. */
export function InstancesSettings() {
  return <>
    <Show when={instancesSupported()}><LinkedInstances /></Show>
    <Show when={!window.api.isWeb && !activeInstance()}><Nearby /><ThisComputer /></Show>
    <WebAccessSettings name={activeInstance()?.label ?? 'this Spillway'} />
  </>;
}

/** Spillways discovery finds on the local network. Being found grants nothing: linking still takes a sign-in link from that computer. */
function Nearby() {
  const [linking, setLinking] = createSignal<NearbySpillway | null>(null);
  const [searching, setSearching] = createSignal(false);
  const [error, setError] = createSignal('');
  const web = () => settings().webAccess;
  let searched: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(searched));
  const search = async () => {
    setSearching(true); setError('');
    try {
      await window.api.searchNearby();
      searched = setTimeout(() => setSearching(false), SEARCH_MS);
    } catch (e) { setError(errorText(e)); setSearching(false); }
  };
  return <>
    <SettingsGroup title="On the local network">
      <SettingRow label="Find other Spillways" help="Lists the ones that can be found. While “Also on the local network” is on below, others on this network can find this computer too, and see its name.">
        <Show when={web().discover}><button type="button" class="btn" disabled={searching()} onClick={() => void search()}>{searching() ? 'Searching…' : 'Search again'}</button></Show>
        <Toggle value={web().discover} onChange={(v) => void updateSettings((d) => void (d.webAccess.discover = v))} />
      </SettingRow>
      <Show when={web().discover}>
        <Show when={error()}><Notice tone="error" role="alert">{error()}</Notice></Show>
        <Show when={instances().nearbyError}>{(reason) => <Notice tone="error" role="alert">{reason()}</Notice>}</Show>
        <For each={instances().nearby} fallback={<p class="secondary" role="status">None found yet. The other computer needs “Find other Spillways” and “Also on the local network” on.</p>}>{(found) => (
          <SettingRow label={found.name} help={found.linkedAs === null ? found.address : `${found.address} · Linked as “${found.linkedAs}”`}>
            <Show when={found.linkedAs === null}><button type="button" class="btn" onClick={() => setLinking(found)}>Link</button></Show>
          </SettingRow>
        )}</For>
      </Show>
    </SettingsGroup>
    <Show when={linking()}>{(found) => <LinkNearby found={found()} onClose={() => setLinking(null)} />}</Show>
  </>;
}

function LinkNearby(props: { found: NearbySpillway; onClose: () => void }) {
  const [link, setLink] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const [problems, setProblems] = createSignal<string[] | null>(null);
  const submit = async () => {
    const invite = parseWebLoginUrl(link());
    if (!invite) return setError('Paste a sign-in link, not an address or access token');
    // Names are only claims; the link says which computer it is for.
    if (invite.pinned && webLanId(invite.pinned.pin) !== props.found.id) return setError(`That sign-in link is for a different computer than ${props.found.address}`);
    setBusy(true); setError('');
    try {
      const result = await window.api.linkInstance(link());
      if (result.problems.length === 0) props.onClose();
      else setProblems(result.problems);
    }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  };
  return (
    <Dialog title={`Link ${props.found.name}`} onClose={props.onClose} actions={
      <Show when={!problems()} fallback={<button type="button" class="btn" onClick={() => props.onClose()}>Done</button>}>
        <button type="button" class="btn" onClick={() => props.onClose()}>Cancel</button>
        <button type="button" class="btn primary" disabled={busy() || !link().trim()} onClick={() => void submit()}>Link</button>
      </Show>
    }>
      <Show when={!problems()} fallback={<p>Linked, except for some of the other instances:</p>}>
        <p>On that computer, open Settings → Instances, select the QR button beside its network address and copy the sign-in link. On a headless one, run <code>spillway-headless --login-url</code>.</p>
        <input class="input" aria-label="Sign-in link" type="password" autocomplete="off" value={link()} onInput={(e) => setLink(e.currentTarget.value)} />
      </Show>
      <Show when={error()}><Notice tone="error" role="alert">{error()}</Notice></Show>
      <For each={problems()}>{(problem) => <Notice tone="error" role="alert">{problem}</Notice>}</For>
    </Dialog>
  );
}

/** Whether other Spillways can control this computer. Only changed here: turning it off from afar couldn't be undone from afar. */
function ThisComputer() {
  const web = () => settings().webAccess;
  return (
    <SettingsGroup title="This computer">
      <SettingRow label="Let other Spillways control this computer" help="Serves this Spillway to linked computers and signed-in browsers, over Tailscale. A linked computer can change everything here, accounts included.">
        <Toggle value={web().enabled} onChange={(v) => void updateSettings((d) => void (d.webAccess.enabled = v))} />
      </SettingRow>
      <Show when={web().enabled}>
        <SettingRow label="Also on the local network" help="For computers without Tailscale. Encrypted; a linked Spillway checks this computer's certificate, and a browser shows a warning.">
          <Toggle value={web().lan} onChange={(v) => void updateSettings((d) => void (d.webAccess.lan = v))} />
        </SettingRow>
        <Show when={web().lan && window.api.platform === 'win32'}><FirewallRow /></Show>
      </Show>
    </SettingsGroup>
  );
}

/** Says when Windows Firewall keeps other computers out, and can let them in on private networks. */
function FirewallRow() {
  const [firewall, { mutate }] = createResource(() => window.api.webFirewall());
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const summary = () => {
    const failed = firewall.error ? errorText(firewall.error) : null;
    return lanFirewallSummary(failed === null ? firewall() ?? null : null, failed, firewall.loading, COMPUTERS);
  };
  const allow = async () => {
    setBusy(true); setError('');
    try {
      const after = await window.api.allowWebFirewall();
      mutate(after);
      // A block rule, such as a declined Windows prompt's, outranks the new ones.
      if (after && privateBlocked(after)) setError('Windows Firewall still blocks Spillway on private networks. Check its rules for Spillway and spillway-tailcat.');
    }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  };
  return <>
    <Show when={summary().help}>{(help) => (
      <SettingRow label="Windows Firewall" help={help()}>
        <Show when={summary().canAllow}><button type="button" class="btn" disabled={busy()} onClick={() => void allow()}>Allow in Windows Firewall</button></Show>
      </SettingRow>
    )}</Show>
    <Show when={error()}><Notice tone="error" role="alert">{error()}</Notice></Show>
  </>;
}

/** Links other Spillways serving their web UI, and chooses which one this page shows. */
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
    const { id, outcome, problems: failed } = await window.api.saveRemoteInstance(d);
    setDraft(null);
    setProblems(failed);
    if (outcome === 'unlinked') setSavedId(id);
    else setMessage(outcome === 'linked' ? 'Instance linked.' : 'Instance saved.');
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
      <SettingRow label={LOCAL_INSTANCE_LABEL} help={window.api.isWeb ? 'The one serving this page.' : "This computer's proxy, accounts and activity."}>{showButton(null)}</SettingRow>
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
        <SettingRow label="Link every instance to the others" help="So any of these computers can control all of them. Turn on “Let other Spillways control this computer” in each desktop app first.">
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
        <SettingRow label="Address" help="Its web UI address, e.g. https://server.tailnet.ts.net or http://100.64.0.2:47331. For one on the local network, copy it there with its #pin= part; http:// works only over Tailscale.">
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
      </>}><p class="secondary">This forgets its address and token here. Nothing changes on that instance.{shownId() === i().id ? ' This page switches back to this Spillway.' : ''}</p></Dialog>
    )}</Show>
  </>;
}
