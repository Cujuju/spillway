import { randomUUID } from 'node:crypto';
import type { INVOKE } from '@shared/ipcChannels';
import {
  normalizeRemoteLabel, parseRemoteAddress,
  type RemoteConnection, type RemoteInstanceDraft, type RemoteInstancesState, type RemoteLinkResult, type RemoteSaveResult, type RemoteTestResult,
} from '@shared/remoteInstances';
import { pairingDigits, parseWebLoginUrl, WEB_PIN, webLanId, type PairingRequest, type WebInstance, type WebInvite } from '@shared/webAccess';
import { introduce, type GroupMember } from './remoteGroup';
import { encryptedOnly, probeRemote, remoteRpc, type RemoteTarget } from './remoteClient';
import { CHANGED_ERROR, createRemoteLinks, REMOVED_ERROR, sameTarget, type AcceptOptions, type RemoteLinksOptions } from './remoteLinks';
import type { StoredRemoteInstance } from './settingsStore';
import type { FoundSpillway } from './webLan';
import { askForCode, cancelCode, redeemCode, type PairingTarget } from './webPairing';

export type Method = keyof typeof INVOKE;

/** Status dots refresh twice a minute; each probe is one small GET per linked instance. */
export const REMOTE_PROBE_INTERVAL_MS = 30_000;

const canClaim = (target: StoredRemoteInstance, connection: RemoteConnection) =>
  connection === 'online' || (connection === 'unauthorized' && !!target.pending) || (connection === 'offline' && !!target.pendingUrl);

export type RemoteHubOptions = Pick<RemoteLinksOptions, 'store' | 'fetch' | 'machineName' | 'instanceId'> & {
  /** Reads the certificate pin at a found Spillway's address (pinnedFetch.ts). */
  readPin(url: string, id: string, signal?: AbortSignal): Promise<string>;
};

/** One window's or browser session's request to link a found Spillway with a code. */
export interface NearbyRequest {
  ask(id: string): Promise<void>;
  link(code: string): Promise<RemoteLinkResult>;
  cancel(): Promise<void>;
}

/** One window or browser session showing an instance, as the hub drives it (remoteSession.ts). */
export interface RemoteViewer {
  activeId(): string | null;
  /** Whether its event stream to the shown instance is open; that stream reports the connection. */
  streaming(): boolean;
  /** Reopens that stream with the instance's current credential. */
  reconnect(): void;
  show(id: string | null): void;
  /** The instance list or a status changed. */
  changed(): void;
}

export type RemoteHub = ReturnType<typeof createRemoteHub>;

/** Reads a pasted sign-in link. Throws a user-facing message. */
export function inviteFromLink(link: string): WebInvite {
  const invite = parseWebLoginUrl(link);
  if (!invite) throw new Error('Use a sign-in link from Settings → Instances on the other Spillway');
  return invite;
}

/** The instances linked to this Spillway and how each is doing, whichever of them its viewers show. */
export function createRemoteHub(given: RemoteHubOptions) {
  const options = { ...given, fetch: encryptedOnly(given.fetch) };
  let probeTimer: ReturnType<typeof setInterval> | undefined;
  let probing = false;
  const viewers = new Set<RemoteViewer>();
  const onlineListeners = new Set<(id: string) => void>();
  const status = new Map<string, { connection: RemoteConnection; error: string | null }>();
  let nearby: FoundSpillway[] = [];
  let nearbyError: string | null = null;
  let pairing: PairingRequest | null = null;
  /** Local network pins that instances linked at another address, such as Tailscale's, report for themselves. */
  const reportedPins = new Map<string, string>();
  const following = new Set<string>();

  const showing = (id: string) => [...viewers].filter((viewer) => viewer.activeId() === id);
  const streamed = (id: string) => showing(id).some((viewer) => viewer.streaming());

  const links = createRemoteLinks({
    ...options,
    onLinked(entry, replaced) {
      for (const viewer of showing(entry.id)) {
        // The open page may have been another Spillway's.
        if (replaced) viewer.show(entry.id);
        else if (viewer.streaming()) viewer.reconnect();
      }
      if (streamed(entry.id)) publish();
      else setStatus(entry.id, 'online', null, true);
    },
    onTaken: (id, reason) => setStatus(id, status.get(id)?.connection ?? 'unknown', reason),
  });
  const { find, claim } = links;

  const isLinked = (found: FoundSpillway) => options.store.list().some(({ id, pin = reportedPins.get(id) }) => pin && webLanId(pin) === found.id);
  const state = (): Omit<RemoteInstancesState, 'activeId'> => ({
    instances: options.store.list().map(({ id, label, url, linked, pin }) => ({ id, label, url, linked: linked === true, pinned: pin !== undefined, ...(status.get(id) ?? { connection: 'unknown', error: null }) })),
    nearby: nearby.filter((found) => !isLinked(found)).map(({ id, name, hosts, port }) => ({ id, name, address: `${hosts[0]}:${port}` })),
    nearbyError,
    pairing,
  });
  const publish = () => { for (const viewer of viewers) viewer.changed(); };
  const setStatus = (id: string, connection: RemoteConnection, error: string | null, linkChanged = false) => {
    const previous = status.get(id);
    if (!linkChanged && previous?.connection === connection && previous.error === error) return;
    status.set(id, { connection, error });
    publish();
    if (connection === 'online' && previous?.connection !== 'online') {
      for (const listener of onlineListeners) listener(id);
    }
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
        // An open stream reconnects there by itself.
        if (moved?.url === url && !streamed(id)) await probe(moved);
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
    if (!streamed(target.id)) setStatus(target.id, connection, online ? taken : message);
    if (taken) return;
    await (canClaim(current, connection) ? claim(current) : links.claiming(target));
    if (connection === 'offline') await follow(current);
  }

  async function probeAll(): Promise<void> {
    if (probing) return;
    probing = true;
    // An open stream covers its instance, except for retrying a link that isn't confirmed yet.
    try { await Promise.all(options.store.list().filter((r) => !streamed(r.id) || !r.linked || r.pending).map((r) => probe(r))); }
    finally { probing = false; }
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

  /** Links the instances here, and this app when `self` is given, to each other: all, or only `id` with the rest. Stops once `signal` aborts. */
  async function introduceEntries(id: string | null, self: GroupMember | null, signal?: AbortSignal): Promise<string[]> {
    signal?.throwIfAborted();
    const problems: string[] = [];
    const members = new Map<string, GroupMember>();
    const seen = new Set([options.instanceId()]);
    await Promise.all(options.store.list().map(async (target) => {
      const { connection, message, instance } = await probeRemote(options.fetch, target);
      if (connection !== 'online') return void problems.push(`${target.label}: ${message}`);
      if (!instance) return void problems.push(`${target.label} needs an update before it can join the others`);
      if (seen.has(instance.id)) return;
      seen.add(instance.id);
      if (!instance.linksOthers) problems.push(`${target.label} needs an update before it can control the others`);
      notePin(target.id, instance);
      // The credential may be replaced meanwhile, but only at the address probed here, or wherever the same certificate moved.
      const call = async (method: Method, args: unknown[]) => {
        signal?.throwIfAborted();
        const current = find(target.id);
        if (!current || current.pin !== target.pin || (!current.pin && current.url !== target.url)) throw new Error(CHANGED_ERROR);
        return remoteRpc(options.fetch, current, method, args);
      };
      members.set(target.id, {
        name: target.label,
        invite: () => call('webInvite', [true]) as Promise<WebInvite | null>,
        accept: instance.linksOthers ? (invite) => call('acceptInvite', [invite]) : null,
      });
    }));
    const joining = id === null ? undefined : members.get(id);
    if (id !== null && !joining) return problems;
    const own = self && { ...self, invite: async () => { signal?.throwIfAborted(); return self.invite(); } };
    return [...problems, ...await introduce([...(own ? [own] : []), ...members.values()], joining)];
  }

  async function accept(invite: WebInvite, accepting?: AcceptOptions): Promise<StoredRemoteInstance> {
    // A link that couldn't be confirmed yet is still listed.
    try { return await links.accept(invite, accepting); }
    finally { publish(); }
  }

  /** Links the Spillway an invite came from, then links it and the others here to each other. */
  async function linkInvite(invite: WebInvite, self: GroupMember, signal?: AbortSignal): Promise<RemoteLinkResult> {
    const { id, label } = await accept(invite, { signal });
    return { label, problems: await introduceEntries(id, self, signal) };
  }

  /** The first of a found Spillway's addresses that answers with the certificate discovery named. */
  async function reach(found: FoundSpillway, signal?: AbortSignal): Promise<PairingTarget> {
    let failure: unknown;
    for (const url of found.hosts.map((host) => `https://${host}:${found.port}`)) {
      try { return { url, pin: await options.readPin(url, found.id, signal) }; }
      catch (error) { signal?.throwIfAborted(); failure = error; }
    }
    throw new Error(`Couldn't reach ${found.name}: ${failure instanceof Error ? failure.message : String(failure)}`);
  }

  function nearbyRequest(self: GroupMember, signal?: AbortSignal): NearbyRequest {
    let asked: { target: PairingTarget; session: string } | null = null;
    let turn = new AbortController();
    const cancel = async () => {
      turn.abort(new Error('Cancelled'));
      turn = new AbortController();
      const previous = asked;
      asked = null;
      // The other computer drops the code by itself soon, so this may fail.
      if (previous) await cancelCode(options.fetch, previous.target, previous.session).catch(() => undefined);
    };
    return {
      cancel,
      async ask(id) {
        await cancel();
        const mine = turn.signal;
        const found = nearby.find((n) => n.id === id);
        if (!found) throw new Error('That computer is no longer found on the network. Search again');
        const target = await reach(found, signal);
        const next = { target, session: await askForCode(options.fetch, target, options.machineName(), signal) };
        if (!mine.aborted) { asked = next; return; }
        // Closed or asked again meanwhile.
        await cancelCode(options.fetch, target, next.session).catch(() => undefined);
        throw new Error('Cancelled');
      },
      async link(code) {
        const digits = pairingDigits(code);
        if (!digits) throw new Error('Enter all 8 digits');
        if (!asked) throw new Error('Ask for a new code');
        const current = asked;
        const ended = signal ? AbortSignal.any([signal, turn.signal]) : turn.signal;
        const invite = await redeemCode(options.fetch, current.target, current.session, digits, ended);
        ended.throwIfAborted();
        if (asked === current) asked = null;
        return linkInvite(invite, self, ended);
      },
    };
  }

  return {
    /** For anything else a viewer asks of an instance; it refuses unencrypted addresses. */
    fetch: options.fetch,
    find,
    state,
    join(viewer: RemoteViewer): () => void {
      viewers.add(viewer);
      return () => { viewers.delete(viewer); };
    },
    /** Calls the instance as its shown page would. */
    call(id: string, method: Method, args: unknown[]): Promise<unknown> {
      const target = find(id);
      if (!target) return Promise.reject(new Error('The shown instance was removed'));
      return method === 'rotateWebToken' ? rotateToken(target, method, args) : remoteRpc(options.fetch, target, method, args);
    },
    /** Best-effort fan-out of one RPC to every linked instance; errors on offline or older peers are ignored. */
    broadcastRpc(method: Method, args: unknown[]): void {
      for (const target of options.store.list()) {
        void remoteRpc(options.fetch, target, method, args).catch(() => undefined);
      }
    },
    /** Fires when a linked instance transitions to online, e.g. after waking from sleep. */
    onOnline(listener: (id: string) => void): () => void {
      onlineListeners.add(listener);
      return () => { onlineListeners.delete(listener); };
    },
    /** What a viewer's event stream to an instance says about it. */
    streamState(id: string, connection: RemoteConnection, error: string | null): void {
      setStatus(id, connection, error);
      const current = find(id);
      if (current && canClaim(current, connection)) void claim(current);
      if (current && connection === 'offline') void follow(current);
    },
    nearbyRequest,
    /** A code for every viewer to show; null takes it away. */
    setPairing(next: PairingRequest | null): void {
      pairing = next;
      publish();
    },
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
    },
    /** A new link is introduced to the others from here: saving a shown instance reloads the page that asked. */
    async save(draft: RemoteInstanceDraft, self: GroupMember | null, signal?: AbortSignal): Promise<RemoteSaveResult> {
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
      const answer = await links.connect(next, !existing, signal);
      status.delete(next.id);
      for (const viewer of showing(next.id)) viewer.show(next.id);
      publish();
      await probe(next, Promise.resolve(answer));
      const { id } = next;
      if (!find(id)?.linked) return { id, outcome: 'unlinked', problems: [] };
      return { id, outcome: 'linked', problems: await introduceEntries(id, self, signal) };
    },
    async remove(id: string): Promise<void> {
      await links.update((list) => list.filter((r) => r.id !== id));
      status.delete(id);
      reportedPins.delete(id);
      for (const viewer of showing(id)) viewer.show(null);
      publish();
    },
    test: async (draft: RemoteInstanceDraft): Promise<RemoteTestResult> => probeRemote(options.fetch, targetFor(draft)),
    accept,
    introduce: introduceEntries,
    /** Links the Spillway a pasted sign-in link came from, then links it and the others here to each other. */
    linkPasted: async (link: string, self: GroupMember, signal?: AbortSignal): Promise<RemoteLinkResult> => linkInvite(inviteFromLink(link), self, signal),
  };
}
