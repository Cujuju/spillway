import { randomUUID } from 'node:crypto';
import { EVENTS, INVOKE } from '@shared/ipcChannels';
import {
  normalizeRemoteLabel, parseRemoteAddress,
  type RemoteConnection, type RemoteInstanceDraft, type RemoteInstancesState, type RemoteSaveResult, type RemoteTestResult,
} from '@shared/remoteInstances';
import { WEB_PIN, webLanId, type WebInstance, type WebInvite } from '@shared/webAccess';
import { introduce, type GroupMember } from './remoteGroup';
import { encryptedOnly, followRemoteEvents, probeRemote, remoteRpc, type RemoteEvents, type RemoteTarget } from './remoteClient';
import { CHANGED_ERROR, createRemoteLinks, REMOVED_ERROR, sameTarget, type RemoteLinksOptions } from './remoteLinks';
import type { StoredRemoteInstance } from './settingsStore';
import type { FoundSpillway } from './webLan';

type Method = keyof typeof INVOKE;

/** Status dots refresh twice a minute; each probe is one small GET per linked instance. */
export const REMOTE_PROBE_INTERVAL_MS = 30_000;

/** Methods this app answers itself while a remote instance is shown: the instance list, clipboard, browser and tray. */
const LOCAL_METHODS: ReadonlySet<Method> = new Set<Method>([
  'remoteInstances', 'saveRemoteInstance', 'removeRemoteInstance', 'testRemoteInstance', 'selectRemoteInstance',
  'linkInstance', 'introduceInstances', 'acceptInvite', 'searchNearby', 'webFirewall', 'allowWebFirewall',
  'openExternal', 'copyText', 'taskbarDark', 'setLimitTrays', 'setAppTooltip',
]);
/** The tray shows this app's own limits; while a remote is shown they keep their last local values. */
const TRAY_METHODS: ReadonlySet<Method> = new Set<Method>(['setLimitTrays', 'setAppTooltip']);
/** This window's and OS's own events. Every other channel comes from the shown instance only. */
const LOCAL_EVENTS: ReadonlySet<string> = new Set<string>([
  EVENTS.onMaximized, EVENTS.onOpenSettings, EVENTS.onOpenProxy, EVENTS.onTaskbarDark, EVENTS.onRemoteInstances,
]);
const INSTANCE_EVENTS: ReadonlySet<string> = new Set<string>(Object.values(EVENTS).filter((channel) => !LOCAL_EVENTS.has(channel)));

export const STALE_PAGE_ERROR = 'Spillway switched instances; this view is reloading';
const canClaim = (target: StoredRemoteInstance, connection: RemoteConnection) =>
  connection === 'online' || (connection === 'unauthorized' && !!target.pending) || (connection === 'offline' && !!target.pendingUrl);

export interface RemoteSessionOptions extends Pick<RemoteLinksOptions, 'store' | 'fetch' | 'machineName' | 'instanceId'> {
  /** Sends one event to the window this session drives. */
  emit(channel: string, payload: unknown): void;
  /** Reloads that window, so its state and subscriptions start over against the shown instance. */
  reload(): void;
}

export type RemoteSession = ReturnType<typeof createRemoteSession>;

/** Which instance the main window shows. Pages are bound to their load's generation, so a pre-switch page never reaches the new instance. */
export function createRemoteSession(given: RemoteSessionOptions) {
  const options = { ...given, fetch: encryptedOnly(given.fetch) };
  let activeId: string | null = null;
  let generation = 0;
  let events: RemoteEvents | null = null;
  let probeTimer: ReturnType<typeof setInterval> | undefined;
  let probing = false;
  const status = new Map<string, { connection: RemoteConnection; error: string | null }>();
  let nearby: FoundSpillway[] = [];
  let nearbyError: string | null = null;
  /** Local network pins that instances linked at another address, such as Tailscale's, report for themselves. */
  const reportedPins = new Map<string, string>();
  const following = new Set<string>();

  const links = createRemoteLinks({
    ...options,
    onLinked(entry, identified) {
      // The open page may have been another Spillway's.
      if (entry.id === activeId && identified) return show(entry.id);
      if (entry.id === activeId && events) openEvents(entry);
      else status.set(entry.id, { connection: 'online', error: null });
      publish();
    },
    onTaken: (id, reason) => setStatus(id, status.get(id)?.connection ?? 'unknown', reason),
  });
  const { find, claim } = links;

  const linkedAs = (found: FoundSpillway) => options.store.list().find(({ id, pin = reportedPins.get(id) }) => pin && webLanId(pin) === found.id)?.label ?? null;
  const state = (): RemoteInstancesState => ({
    activeId,
    instances: options.store.list().map(({ id, label, url, linked }) => ({ id, label, url, linked: linked === true, ...(status.get(id) ?? { connection: 'unknown', error: null }) })),
    nearby: nearby.map((found) => ({ id: found.id, name: found.name, address: `${found.hosts[0]}:${found.port}`, linkedAs: linkedAs(found) })),
    nearbyError,
  });
  const publish = () => options.emit(EVENTS.onRemoteInstances, state());
  const setStatus = (id: string, connection: RemoteConnection, error: string | null) => {
    const previous = status.get(id);
    if (previous?.connection === connection && previous.error === error) return;
    status.set(id, { connection, error });
    publish();
  };

  /** Rotating with the access token itself would cut this app off, so its own credential comes first. */
  async function rotateToken(target: StoredRemoteInstance, method: Method, args: unknown[]): Promise<unknown> {
    const linked = await claim(target) && find(target.id);
    if (!linked || !linked.linked) throw new Error('Not rotated: this link still depends on the current token. Update that Spillway, then try again.');
    return remoteRpc(options.fetch, linked, method, args);
  }

  function notePin(id: string, instance: Partial<WebInstance> | undefined): void {
    const pin = instance?.pin;
    if (typeof pin !== 'string' || !WEB_PIN.test(pin) || reportedPins.get(id) === pin) return;
    reportedPins.set(id, pin);
    if (nearby.length > 0) publish();
  }

  /**
   * Moves an instance linked over the local network to where discovery finds it now. Discovery only suggests
   * addresses: one gets the credential only if its certificate matches the saved pin.
   */
  async function follow(target: StoredRemoteInstance): Promise<void> {
    const { id, pin } = target;
    const found = pin && !target.pendingUrl ? nearby.find((n) => n.id === webLanId(pin)) : undefined;
    if (!found || following.has(id)) return;
    following.add(id);
    try {
      for (const url of found.hosts.map((host) => `https://${host}:${found.port}`)) {
        if (url === target.url) continue;
        const { connection, instance } = await probeRemote(options.fetch, { url, pin, token: target.token });
        if (connection === 'offline' || (target.instance !== undefined && instance?.id !== target.instance)) continue;
        await links.update((list) => list.map((r) => (r.id === id && sameTarget(r, target) ? { ...r, url } : r)));
        publish();
        const moved = find(id);
        // The shown instance's stream reconnects there by itself.
        if (moved?.url === url && id !== activeId) await probe(moved);
        return;
      }
    } catch (err) {
      console.error('[remote] could not follow an instance to its new address:', err);
    } finally { following.delete(id); }
  }

  async function probe(target: StoredRemoteInstance, reading = probeRemote(options.fetch, target)): Promise<void> {
    const { connection, message, instance } = await reading;
    const current = find(target.id);
    if (!current || !sameTarget(current, target)) return;
    const online = connection === 'online';
    if (online) notePin(target.id, instance);
    const taken = online ? await links.identify(current, instance?.id) : null;
    // The shown instance's state comes from its event stream.
    if (target.id !== activeId) setStatus(target.id, connection, online ? taken : message);
    if (taken) return;
    await (canClaim(current, connection) ? claim(current) : links.claiming(target));
    if (connection === 'offline') await follow(current);
  }

  async function probeAll(): Promise<void> {
    if (probing) return;
    probing = true;
    // The shown instance's stream covers it, except for retrying a link that isn't confirmed yet.
    try { await Promise.all(options.store.list().filter((r) => r.id !== activeId || !r.linked || r.pending).map((r) => probe(r))); }
    finally { probing = false; }
  }

  function openEvents(target: StoredRemoteInstance): void {
    events?.close();
    const shown = generation;
    events = followRemoteEvents(options.fetch, () => find(target.id) ?? target,
      (channel, payload) => { if (shown === generation && INSTANCE_EVENTS.has(channel)) options.emit(channel, payload); },
      (connection, error) => {
        if (shown !== generation) return;
        setStatus(target.id, connection, error);
        const current = find(target.id);
        if (current && canClaim(current, connection)) void claim(current);
        if (current && connection === 'offline') void follow(current);
      });
  }

  function show(id: string | null): void {
    events?.close();
    events = null;
    generation++;
    activeId = id;
    const target = id === null ? undefined : find(id);
    if (target) openEvents(target);
    publish();
    options.reload();
  }

  function targetFor(draft: RemoteInstanceDraft): RemoteTarget {
    const { url, pin: entered } = parseRemoteAddress(draft.url);
    const saved = draft.id === null ? undefined : find(draft.id);
    // The form shows a saved address without its pin.
    const pin = entered ?? (saved?.url === url ? saved.pin : undefined);
    // A saved token only ever goes to the address it was saved for.
    const token = draft.token.trim() || (saved?.url === url && saved.pin === pin ? saved.token : undefined);
    if (!token) throw new Error(saved ? 'Enter the access token for the new address' : 'Enter the access token');
    return { url, pin, token };
  }

  /** Links the instances here, and this app when `self` is given, to each other: all, or only `id` with the rest. */
  async function introduceEntries(id: string | null, self: GroupMember | null): Promise<string[]> {
    const problems: string[] = [];
    const members = new Map<string, GroupMember>();
    const seen = new Set([options.instanceId()]);
    await Promise.all(options.store.list().map(async (target) => {
      const { connection, message, instance } = await probeRemote(options.fetch, target);
      if (connection !== 'online') return void problems.push(`${target.label}: ${message}`);
      if (!instance) return void problems.push(`${target.label} needs an update before it can join the others`);
      if (seen.has(instance.id)) return;
      seen.add(instance.id);
      notePin(target.id, instance);
      // The credential may be replaced meanwhile, but only at the address probed here, or wherever the same certificate moved.
      const call = async (method: Method, args: unknown[]) => {
        const current = find(target.id);
        if (!current || current.pin !== target.pin || (!current.pin && current.url !== target.url)) throw new Error(CHANGED_ERROR);
        return remoteRpc(options.fetch, current, method, args);
      };
      members.set(target.id, {
        name: target.label,
        invite: () => call('webInvite', []) as Promise<WebInvite | null>,
        accept: instance.linksOthers ? (invite) => call('acceptInvite', [invite]) : null,
      });
    }));
    const joining = id === null ? undefined : members.get(id);
    if (id !== null && !joining) return problems;
    return [...problems, ...await introduce([...(self ? [self] : []), ...members.values()], joining)];
  }

  return {
    /** The generation a page loading now is bound to. */
    generation: () => generation,
    state,
    /** What discovery sees now, and why it doesn't fully work. */
    setNearby(found: FoundSpillway[], error: string | null): void {
      nearby = found;
      nearbyError = error;
      publish();
      for (const target of options.store.list()) if (status.get(target.id)?.connection === 'offline') void follow(target);
    },
    start(): void {
      if (probeTimer) return;
      void probeAll();
      probeTimer = setInterval(() => void probeAll(), REMOTE_PROBE_INTERVAL_MS);
      probeTimer.unref?.();
    },
    dispose(): void {
      clearInterval(probeTimer);
      probeTimer = undefined;
      events?.close();
      events = null;
    },
    /** Whether a local event reaches the window: not while a remote instance is shown, unless it is the window's own. */
    passesLocalEvent: (channel: string) => activeId === null || !INSTANCE_EVENTS.has(channel),
    /**
     * Routes one invoke from the main window. Undefined: answer it locally.
     * Rejects calls from a page loaded before the last switch.
     */
    route(method: Method, args: unknown[], pageGeneration: unknown): Promise<unknown> | undefined {
      if (pageGeneration !== generation) return Promise.reject(new Error(STALE_PAGE_ERROR));
      if (LOCAL_METHODS.has(method)) return activeId !== null && TRAY_METHODS.has(method) ? Promise.resolve(undefined) : undefined;
      if (activeId === null) return undefined;
      const target = find(activeId);
      if (target && method === 'rotateWebToken') return rotateToken(target, method, args);
      return target ? remoteRpc(options.fetch, target, method, args) : Promise.reject(new Error('The shown instance was removed'));
    },
    /** A new link is introduced to the others from here: saving the shown instance reloads the page that asked. */
    async save(draft: RemoteInstanceDraft, self: GroupMember | null): Promise<RemoteSaveResult> {
      const existing = draft.id === null ? undefined : find(draft.id);
      if (draft.id !== null && !existing) throw new Error(REMOVED_ERROR);
      const target = targetFor(draft);
      const label = normalizeRemoteLabel(draft.label);
      if (existing && sameTarget(existing, target)) {
        // A rename keeps whatever credential is saved by then; a claim may have just replaced it.
        await links.update((list) => list.map((r) => (r.id === existing.id ? { ...r, label } : r)));
        publish();
        return { id: existing.id, outcome: find(existing.id)?.linked ? 'saved' : 'unlinked', problems: [] };
      }
      const next: StoredRemoteInstance = { id: existing?.id ?? randomUUID(), label, ...target };
      const answer = await links.connect(next, !existing);
      status.delete(next.id);
      if (next.id === activeId) show(next.id);
      else publish();
      await probe(next, Promise.resolve(answer));
      const { id } = next;
      if (!find(id)?.linked) return { id, outcome: 'unlinked', problems: [] };
      return { id, outcome: 'linked', problems: await introduceEntries(id, self) };
    },
    async remove(id: string): Promise<RemoteInstancesState> {
      await links.update((list) => list.filter((r) => r.id !== id));
      status.delete(id);
      reportedPins.delete(id);
      if (id === activeId) show(null);
      else publish();
      return state();
    },
    test: async (draft: RemoteInstanceDraft): Promise<RemoteTestResult> => probeRemote(options.fetch, targetFor(draft)),
    async accept(invite: WebInvite): Promise<StoredRemoteInstance> {
      // A link that couldn't be confirmed yet is still listed.
      try { return await links.accept(invite); }
      finally { publish(); }
    },
    introduce: introduceEntries,
    select(id: string | null): void {
      if (id !== null && !find(id)) throw new Error(REMOVED_ERROR);
      show(id);
    },
  };
}
