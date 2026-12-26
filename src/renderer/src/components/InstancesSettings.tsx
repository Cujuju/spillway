import { createResource, createSignal, For, onCleanup, Show } from 'solid-js';
import type { NearbySpillway, RemoteInstanceDraft, RemoteInstanceInfo } from '@shared/remoteInstances';
import { activeInstance, CONNECTION_LABELS, instances, instancesSupported, LOCAL_INSTANCE_LABEL, showInstance } from '../lib/instances';
import { COMPUTERS, firewallNeedsAction, lanFirewallSummary, privateBlocked } from '../lib/lanFirewall';
import { settings, updateSettings } from '../store';
import { errorText, InstanceDialog, LinkNearby, OpenWebPage, PasteSignInLink } from './InstanceDialogs';
import { Dialog, ExpandRow, Notice, Select, SettingRow, SettingsGroup, Toggle } from './ui';
import { createWebAccess, LinkedToRows, SignInLinkRow, TokenRow, WebAccessNotices, WebAddressRows } from './WebAccessSettings';

const NEW_INSTANCE: RemoteInstanceDraft = { id: null, label: '', url: '', token: '' };
const NOT_LINKED_MESSAGE = 'Saved, but not linked yet. It links when it next connects; until then, rotating its access token disconnects it. Afterwards, select Link all under Advanced to link it to the others.';
/** How long the first replies to a new search take (browseBurst in mobile/transport/web_discovery.go). */
const SEARCH_MS = 4_000;

/** This computer's own switch; only its own window has it, as turning it off from afar couldn't be undone from afar. */
const ownsSwitch = () => !window.api.isWeb && !activeInstance();
/** Headless always looks for others, unless started otherwise. */
const searches = () => instancesSupported() && !activeInstance() && (window.api.isWeb || settings().webAccess.enabled);

/** Settings → Instances: the computers linked with this one, and how others reach the shown one. */
export function InstancesSettings() {
  const name = () => activeInstance()?.label ?? 'this Spillway';
  const access = createWebAccess(name);
  const firewall = createFirewall();
  const [message, setMessage] = createSignal(''), [error, setError] = createSignal('');
  const [problems, setProblems] = createSignal<string[]>([]);
  const [savedId, setSavedId] = createSignal<string | null>(null);
  const awaitingLink = () => instances().instances.some((i) => i.id === savedId() && !i.linked);
  const [editing, setEditing] = createSignal<RemoteInstanceDraft | null>(null);
  const report = (next: { message?: string; error?: string; problems?: string[]; savedId?: string }) => {
    setMessage(next.message ?? ''); setError(next.error ?? ''); setProblems(next.problems ?? []); setSavedId(next.savedId ?? null);
  };
  return <>
    <SettingsGroup title={instancesSupported() ? 'Linked computers' : 'Web access'}>
      <Show when={ownsSwitch()}>
        <SettingRow label="Link this computer with others" help="Finds your other computers, and lets linked ones control this one, accounts included. Encrypted, over Tailscale and the local network.">
          <Toggle label="Link this computer with others" value={settings().webAccess.enabled} onChange={(v) => void updateSettings((d) => void (d.webAccess.enabled = v))} />
        </SettingRow>
        <Show when={firewallNeedsAction(firewall.summary())}><FirewallRow firewall={firewall} /></Show>
      </Show>
      <WebAccessNotices access={access} />
      <Show when={instancesSupported()}><Computers onEdit={setEditing} report={report} /></Show>
      <SignInLinkRow access={access} />
      <Show when={message()}><Notice tone="info" role="status">{message()}</Notice></Show>
      <For each={problems()}>{(problem) => <Notice tone="error" role="alert">{problem}</Notice>}</For>
      <Show when={awaitingLink()}><Notice tone="info" role="status">{NOT_LINKED_MESSAGE}</Notice></Show>
      <Show when={error()}><Notice tone="error" role="alert">{error()}</Notice></Show>
    </SettingsGroup>
    <SettingsGroup>
      <ExpandRow stateKey="instances.advanced" label="Advanced" help={`Addresses, the access token and what can control ${name()}.`} action="Details">
        <WebAddressRows access={access} />
        <Show when={ownsSwitch() && !firewallNeedsAction(firewall.summary())}><FirewallRow firewall={firewall} /></Show>
        <TokenRow access={access} />
        <Show when={instancesSupported()}>
          <SettingRow label="Link with an access token" help="By address, when you can't get a sign-in link.">
            <button type="button" class="btn" onClick={() => setEditing({ ...NEW_INSTANCE })}>Add…</button>
          </SettingRow>
          <Show when={instances().instances.length > 0}><LinkAllRow /></Show>
        </Show>
        <LinkedToRows access={access} />
      </ExpandRow>
    </SettingsGroup>
    <Show when={editing()} keyed>{(start) => (
      <InstanceDialog start={start} onClose={() => setEditing(null)} onSaved={({ id, outcome, problems: failed }) => {
        setEditing(null);
        report({ problems: failed, ...(outcome === 'unlinked' ? { savedId: id } : { message: outcome === 'linked' ? 'Linked.' : 'Saved.' }) });
      }} />
    )}</Show>
  </>;
}

type Report = (next: { message?: string; error?: string; problems?: string[] }) => void;
type InstanceAction = 'edit' | 'open' | 'remove';
const INSTANCE_ACTIONS: { value: InstanceAction; label: string }[] = [
  { value: 'edit', label: 'Edit…' }, { value: 'open', label: 'Open web page' }, { value: 'remove', label: 'Remove…' },
];

/** Every computer once: this one, the linked ones, then those only found so far. Being found grants nothing. */
function Computers(props: { onEdit: (draft: RemoteInstanceDraft) => void; report: Report }) {
  const [busy, setBusy] = createSignal(false);
  const [removing, setRemoving] = createSignal<RemoteInstanceInfo | null>(null);
  const [opening, setOpening] = createSignal<{ name: string; address: string } | null>(null);
  const [linking, setLinking] = createSignal<NearbySpillway | null>(null);
  const [pasting, setPasting] = createSignal(false);
  const [searching, setSearching] = createSignal(false);
  let searched: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(searched));
  const search = async () => {
    setSearching(true); props.report({});
    try {
      await window.api.searchNearby();
      searched = setTimeout(() => setSearching(false), SEARCH_MS);
    } catch (e) { props.report({ error: errorText(e) }); setSearching(false); }
  };
  const action = async (work: () => Promise<unknown>) => {
    setBusy(true); props.report({});
    try { await work(); }
    catch (e) { props.report({ error: errorText(e) }); }
    finally { setBusy(false); setRemoving(null); }
  };
  const run = (choice: InstanceAction, i: RemoteInstanceInfo) => {
    if (choice === 'edit') props.onEdit({ id: i.id, label: i.label, url: i.url, token: '' });
    else if (choice === 'remove') setRemoving(i);
    else if (i.pinned) setOpening({ name: i.label, address: i.url.replace('https://', '') });
    else void window.api.openExternal(i.url);
  };
  const shownId = () => instances().activeId;
  const showButton = (id: string | null) => (
    <button type="button" class="btn" disabled={busy() || shownId() === id} onClick={() => void action(() => showInstance(id))}>{shownId() === id ? 'Shown' : 'Show'}</button>
  );
  const status = (i: RemoteInstanceInfo) => `${CONNECTION_LABELS[i.connection]}${i.error ? `: ${i.error}` : ''}${i.linked ? '' : ' · Not linked yet'}`;
  return <>
    <SettingRow label={LOCAL_INSTANCE_LABEL} help={window.api.isWeb ? 'The one serving this page.' : 'This computer.'}>{showButton(null)}</SettingRow>
    <For each={instances().instances}>{(i) => (
      <SettingRow label={i.label} help={status(i)}>
        {showButton(i.id)}
        <Select label={`More for ${i.label}`} placeholder="More" title={i.url} disabled={busy()} options={INSTANCE_ACTIONS} onChange={(choice) => run(choice, i)} />
      </SettingRow>
    )}</For>
    <Show when={searches()}>
      <For each={instances().nearby}>{(found) => (
        <SettingRow label={found.name} help={`Found at ${found.address} · Not linked`}>
          <button type="button" class="btn primary" onClick={() => setLinking(found)}>Link</button>
          <button type="button" class="btn" onClick={() => setOpening(found)}>Open web page</button>
        </SettingRow>
      )}</For>
      <Show when={instances().nearbyError}>{(reason) => <Notice tone="error" role="alert">{reason()}</Notice>}</Show>
    </Show>
    <SettingRow label="Link another computer" help={searches()
      ? 'It appears above once linking is on there too. Not listed? Paste its sign-in link instead.'
      : 'Paste a sign-in link from it.'}>
      <Show when={searches()}><button type="button" class="btn" disabled={searching()} onClick={() => void search()}>{searching() ? 'Searching…' : 'Search again'}</button></Show>
      <button type="button" class="btn" onClick={() => setPasting(true)}>Paste link…</button>
    </SettingRow>
    <Show when={linking()} keyed>{(found) => <LinkNearby found={found} onClose={() => setLinking(null)} />}</Show>
    <Show when={opening()}>{(target) => <OpenWebPage name={target().name} address={target().address} onClose={() => setOpening(null)} />}</Show>
    <Show when={pasting()}>
      <PasteSignInLink onClose={() => setPasting(false)} onLinked={({ label, problems }) => { setPasting(false); props.report({ message: `${label} linked.`, problems }); }} />
    </Show>
    <Show when={removing()}>{(i) => (
      <Dialog title={`Remove ${i().label}?`} onClose={() => setRemoving(null)} actions={<>
        <button type="button" class="btn" onClick={() => setRemoving(null)}>Cancel</button>
        <button type="button" class="btn danger" disabled={busy()} onClick={() => void action(() => window.api.removeRemoteInstance(i().id))}>Remove</button>
      </>}><p class="secondary">This forgets its address and token here. Nothing changes on that computer.{shownId() === i().id ? ' This page switches back to this Spillway.' : ''}</p></Dialog>
    )}</Show>
  </>;
}

/** Links the linked computers to each other. Says how it went here, beside the button. */
function LinkAllRow() {
  const [busy, setBusy] = createSignal(false);
  const [linked, setLinked] = createSignal(false);
  const [problems, setProblems] = createSignal<string[]>([]);
  const linkAll = async () => {
    setBusy(true); setLinked(false); setProblems([]);
    try {
      const failed = await window.api.introduceInstances(null);
      setProblems(failed);
      setLinked(failed.length === 0);
    } catch (e) { setProblems([errorText(e)]); }
    finally { setBusy(false); }
  };
  return <>
    <SettingRow label="Link every computer to the others" help="Repairs a group in which some can't control the others, such as after one was off.">
      <button type="button" class="btn" disabled={busy()} onClick={() => void linkAll()}>Link all</button>
    </SettingRow>
    <Show when={linked()}><Notice tone="info" role="status">Every computer is linked to the others.</Notice></Show>
    <For each={problems()}>{(problem) => <Notice tone="error" role="alert">{problem}</Notice>}</For>
  </>;
}

/** What Windows Firewall does to other computers, while this one serves them. */
function createFirewall() {
  const [verdict, { mutate }] = createResource(() => ownsSwitch() && window.api.platform === 'win32' && settings().webAccess.enabled, () => window.api.webFirewall());
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const summary = () => {
    if (!settings().webAccess.enabled) return lanFirewallSummary(null, null, false, COMPUTERS);
    const failed = verdict.error ? errorText(verdict.error) : null;
    return lanFirewallSummary(failed === null ? verdict() ?? null : null, failed, verdict.loading, COMPUTERS);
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
  return { summary, busy, error, allow };
}

function FirewallRow(props: { firewall: ReturnType<typeof createFirewall> }) {
  return <>
    <Show when={props.firewall.summary().help}>{(help) => (
      <SettingRow label="Windows Firewall" help={help()}>
        <Show when={props.firewall.summary().canAllow}><button type="button" class="btn" disabled={props.firewall.busy()} onClick={() => void props.firewall.allow()}>Allow in Windows Firewall</button></Show>
      </SettingRow>
    )}</Show>
    <Show when={props.firewall.error()}><Notice tone="error" role="alert">{props.firewall.error()}</Notice></Show>
  </>;
}
