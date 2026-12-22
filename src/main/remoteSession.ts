import { randomBytes, randomUUID } from 'node:crypto';
import { EVENTS, INVOKE } from '@shared/ipcChannels';
import {
  normalizeRemoteLabel, normalizeRemoteUrl, REMOTE_LABEL_MAX,
  type RemoteConnection, type RemoteInstanceDraft, type RemoteInstancesState, type RemoteTestResult,
} from '@shared/remoteInstances';
import type { WebInvite } from '@shared/webAccess';
import { introduce, type GroupMember } from './remoteGroup';
import { claimRemoteLink, followRemoteEvents, linkWithCode, probeRemote, remoteRpc, type RemoteEvents, type RemoteFetch, type RemoteTarget } from './remoteClient';
import type { StoredRemoteInstance } from './settingsStore';

type Method = keyof typeof INVOKE;

/** Status dots refresh twice a minute; each probe is one small GET per linked instance. */
export const REMOTE_PROBE_INTERVAL_MS = 30_000;

/** Methods this app answers itself while a remote instance is shown: the instance list, clipboard, browser and tray. */
const LOCAL_METHODS: ReadonlySet<Method> = new Set<Method>([
  'remoteInstances', 'saveRemoteInstance', 'removeRemoteInstance', 'testRemoteInstance', 'selectRemoteInstance',
  'linkInstance', 'introduceInstances', 'acceptInvite',
  'openExternal', 'copyText', 'taskbarDark', 'setLimitTrays', 'setAppTooltip',
]);
/** The tray shows this app's own limits; while a remote is shown they keep their last local values. */
const TRAY_METHODS: ReadonlySet<Method> = new Set<Method>(['setLimitTrays', 'setAppTooltip']);
/** This window's and OS's own events. Every other channel comes from the shown instance only. */
const LOCAL_EVENTS: ReadonlySet<string> = new Set<string>([
  EVENTS.onMaximized, EVENTS.onOpenSettings, EVENTS.onOpenProxy, EVENTS.onTaskbarDark, EVENTS.onRemoteInstances,
]);
const INSTANCE_EVENTS: ReadonlySet<string> = new Set<string>(Object.values(EVENTS).filter((channel) => !LOCAL_EVENTS.has(channel)));

const CREDENTIAL_BYTES = 32;
const SELF_LINK_ERROR = 'That is this Spillway. Use the address or link of the one you want to add';
const CHANGED_ERROR = 'it was changed or removed here meanwhile';
export const STALE_PAGE_ERROR = 'Spillway switched instances; this view is reloading';
const sameTarget = (a: RemoteTarget, b: RemoteTarget) => a.url === b.url && a.token === b.token;
const canClaim = (target: StoredRemoteInstance, connection: RemoteConnection) =>
  connection === 'online' || (connection === 'unauthorized' && !!target.pending);

export interface RemoteStore {
  list(): StoredRemoteInstance[];
  save(list: StoredRemoteInstance[]): Promise<void>;
}

export interface RemoteSessionOptions {
  store: RemoteStore;
  fetch: RemoteFetch;
  /** Names this app in the linked instance's list. */
  machineName(): string;
  /** This app's own id (webInstanceId), so it never links to itself; undefined until it first serves its web API. */
  instanceId(): string | undefined;
  /** Sends one event to the window this session drives. */
  emit(channel: string, payload: unknown): void;
  /** Reloads that window, so its state and subscriptions start over against the shown instance. */
  reload(): void;
}

export type RemoteSession = ReturnType<typeof createRemoteSession>;

/** Which instance the main window shows. Pages are bound to their load's generation, so a pre-switch page never reaches the new instance. */
export function createRemoteSession(options: RemoteSessionOptions) {
  let activeId: string | null = null;
  let generation = 0;
  let events: RemoteEvents | null = null;
  let probeTimer: ReturnType<typeof setInterval> | undefined;
  let probing = false;
  const status = new Map<string, { connection: RemoteConnection; error: string | null }>();

  const claims = new Map<string, { target: RemoteTarget; result: Promise<boolean> }>();
  let writes: Promise<void> = Promise.resolve();
  let accepting: Promise<unknown> = Promise.resolve();

  /** Applies one change at a time, so a finished claim and an edit never overwrite each other. */
  function updateList(change: (list: StoredRemoteInstance[]) => StoredRemoteInstance[]): Promise<void> {
    const write = writes.then(() => options.store.save(change(options.store.list())));
    writes = write.catch(() => undefined);
    return write;
  }

  const find = (id: string) => options.store.list().find((r) => r.id === id);
  const state = (): RemoteInstancesState => ({
    activeId,
    instances: options.store.list().map(({ id, label, url, linked }) => ({ id, label, url, linked: linked === true, ...(status.get(id) ?? { connection: 'unknown', error: null }) })),
  });
  const publish = () => options.emit(EVENTS.onRemoteInstances, state());
  const setStatus = (id: string, connection: RemoteConnection, error: string | null) => {
    const previous = status.get(id);
    if (previous?.connection === connection && previous.error === error) return;
    status.set(id, { connection, error });
    publish();
  };

  const newCredential = () => randomBytes(CREDENTIAL_BYTES).toString('base64url');

  /** Swaps the access token for this app's own credential, so rotating that token never unlinks it. */
  async function claimNow(target: StoredRemoteInstance): Promise<boolean> {
    const { id, pending } = target;
    const token = pending ?? newCredential();
    if (!pending) await updateList((list) => list.map((r) => r.id === id && sameTarget(r, target) ? { ...r, pending: token } : r));
    if (find(id)?.pending !== token) return false;
    if (!await claimRemoteLink(options.fetch, target, { id, name: options.machineName(), token })) return false;
    await updateList((list) => list.map((r) => {
      if (r.id !== id || r.pending !== token) return r;
      const linked: StoredRemoteInstance = { ...r, token, linked: true };
      delete linked.pending;
      return linked;
    }));
    const linked = find(id);
    if (linked?.token !== token) return false;
    if (id === activeId && events) openEvents(linked);
    else status.set(id, { connection: 'online', error: null });
    publish();
    return true;
  }

  function claim(target: StoredRemoteInstance): Promise<boolean> {
    const { id } = target;
    const current = find(id);
    if (!current || !sameTarget(current, target)) return Promise.resolve(false);
    if (current.linked) return Promise.resolve(true);
    const pending = claims.get(id);
    if (pending) return sameTarget(pending.target, target) ? pending.result : pending.result.then(() => claim(target));
    const result = claimNow(current)
      .catch((err: unknown) => { console.error('[remote] could not get a lasting credential:', err); return false; })
      .finally(() => claims.delete(id));
    claims.set(id, { target, result });
    return result;
  }

  /** Rotating with the access token itself would cut this app off, so its own credential comes first. */
  async function rotateToken(target: StoredRemoteInstance, method: Method, args: unknown[]): Promise<unknown> {
    const linked = await claim(target) && find(target.id);
    if (!linked || !linked.linked) throw new Error('Not rotated: this link still depends on the current token. Update that Spillway, then try again.');
    return remoteRpc(options.fetch, linked, method, args);
  }

  /** Why a Spillway can't be added again: it is this one, or another entry already holds it. Older versions send no id. */
  function takenBy(instance: string | undefined, entryId: string | null): string | null {
    if (instance === undefined) return null;
    if (instance === options.instanceId()) return SELF_LINK_ERROR;
    const other = options.store.list().find((r) => r.instance === instance && r.id !== entryId);
    return other ? `That Spillway is already linked as “${other.label}”` : null;
  }

  async function probe(target: StoredRemoteInstance, reading = probeRemote(options.fetch, target)): Promise<void> {
    const result = await reading;
    const current = find(target.id);
    if (!current || !sameTarget(current, target)) return;
    const instance = result.connection === 'online' ? result.instance?.id : undefined;
    if (instance && current.instance !== instance) await updateList((list) => list.map((r) => (r.id === target.id && sameTarget(r, target) ? { ...r, instance } : r)));
    // The shown instance's state comes from its event stream.
    if (target.id !== activeId) setStatus(target.id, result.connection, result.connection === 'online' ? null : result.message);
    const pending = claims.get(target.id);
    if (canClaim(current, result.connection)) await claim(current);
    else if (pending && sameTarget(pending.target, target)) await pending.result;
  }

  async function probeAll(): Promise<void> {
    if (probing) return;
    probing = true;
    // The shown instance's stream covers it, except for retrying a link that isn't confirmed yet.
    try { await Promise.all(options.store.list().filter((r) => r.id !== activeId || !r.linked).map((r) => probe(r))); }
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
      });
  }

  /** Links the Spillway an invite came from. A link that still works is kept, and one that doesn't is replaced. */
  async function acceptNow({ urls, code, instance: expected }: WebInvite): Promise<StoredRemoteInstance> {
    const probes = await Promise.all(urls.map((url) => probeRemote(options.fetch, { url, token: '' })));
    const reached = probes.findIndex(({ connection, instance }) => connection !== 'offline' && (expected === null || instance?.id === expected));
    if (reached < 0) throw new Error(`Couldn't reach that Spillway: ${probes.find(({ connection }) => connection === 'offline')?.message ?? 'another one answered at its address'}`);
    const instance = probes[reached]!.instance?.id;
    if (!instance) throw new Error('Update that Spillway, then try again');
    if (instance === options.instanceId()) throw new Error(SELF_LINK_ERROR);
    const url = normalizeRemoteUrl(urls[reached]!);
    // An entry known to be another Spillway stays that one's, even if its address moved here.
    const entry = () => {
      const list = options.store.list();
      return list.find((r) => r.instance === instance) ?? list.find((r) => r.url === url && r.instance === undefined);
    };
    let saved = entry();
    while (saved && claims.has(saved.id)) {
      await claims.get(saved.id)!.result;
      saved = entry();
    }
    const id = saved?.id ?? randomUUID();
    const linking = linkEntry(id, saved, { url, code, instance });
    // Both register a credential under this id, so a claim waits for the link.
    const settled = linking.then(() => true, () => false).finally(() => claims.delete(id));
    claims.set(id, { target: saved ?? { url, token: '' }, result: settled });
    const next = await linking;
    await settled;
    return next;
  }

  async function linkEntry(id: string, saved: StoredRemoteInstance | undefined, to: { url: string; code: string; instance: string }): Promise<StoredRemoteInstance> {
    if (saved?.linked && saved.instance === to.instance && (await probeRemote(options.fetch, saved)).connection === 'online') return saved;
    const { url, code, instance } = to;
    const token = newCredential();
    await linkWithCode(options.fetch, url, { id, name: options.machineName(), token, code });
    const linked = await probeRemote(options.fetch, { url, token });
    if (linked.connection !== 'online') throw new Error(`Not linked: ${linked.message}`);
    const link = { url, token, linked: true, instance } as const;
    if (saved) {
      await updateList((list) => list.map((r) => (r.id === id && sameTarget(r, saved) ? { id, label: r.label, ...link } : r)));
    } else {
      const label = Array.from(linked.instance?.name ?? '').slice(0, REMOTE_LABEL_MAX).join('') || new URL(url).hostname;
      await updateList((list) => [...list, { id, label, ...link }]);
    }
    const next = find(id);
    if (next?.token !== token) throw new Error(`Not linked: ${CHANGED_ERROR}`);
    // Without a known id before, the open page may have been another Spillway's.
    if (id === activeId && saved?.instance !== instance) show(id);
    else if (id === activeId) openEvents(next);
    else status.set(id, { connection: 'online', error: null });
    publish();
    return next;
  }

  /** One at a time, so two invites from the same Spillway never add it twice. */
  function accept(invite: WebInvite): Promise<StoredRemoteInstance> {
    const result = accepting.then(() => acceptNow(invite));
    accepting = result.catch(() => undefined);
    return result;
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
    const url = normalizeRemoteUrl(draft.url);
    const saved = draft.id === null ? undefined : find(draft.id);
    // A saved token only ever goes to the address it was saved for.
    const token = draft.token.trim() || (saved?.url === url ? saved.token : undefined);
    if (!token) throw new Error(saved ? 'Enter the access token for the new address' : 'Enter the access token');
    return { url, token };
  }

  return {
    /** The generation a page loading now is bound to. */
    generation: () => generation,
    state,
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
    async save(draft: RemoteInstanceDraft): Promise<RemoteInstancesState> {
      const list = options.store.list();
      const existing = draft.id === null ? undefined : list.find((r) => r.id === draft.id);
      if (draft.id !== null && !existing) throw new Error('That instance was removed');
      const { url, token } = targetFor(draft);
      const label = normalizeRemoteLabel(draft.label);
      const reconnect = url !== existing?.url || token !== existing.token;
      const next: StoredRemoteInstance = { id: existing?.id ?? randomUUID(), label, url, token };
      const reading = reconnect ? await probeRemote(options.fetch, next) : undefined;
      const taken = takenBy(reading?.instance?.id, existing?.id ?? null);
      if (taken) throw new Error(taken);
      // A rename keeps whatever credential is saved by then; a claim may have just replaced it.
      await updateList((saved) => (existing ? saved.map((r) => (r.id !== next.id ? r : reconnect ? next : { ...r, label })) : [...saved, next]));
      if (reconnect) status.delete(next.id);
      if (reconnect && next.id === activeId) show(next.id);
      else publish();
      if (reading) await probe(next, Promise.resolve(reading));
      return state();
    },
    async remove(id: string): Promise<RemoteInstancesState> {
      await updateList((list) => list.filter((r) => r.id !== id));
      status.delete(id);
      if (id === activeId) show(null);
      else publish();
      return state();
    },
    test: async (draft: RemoteInstanceDraft): Promise<RemoteTestResult> => probeRemote(options.fetch, targetFor(draft)),
    accept,
    /** Links the instances here, and this app when `self` is given, to each other: all, or only `id` with the rest. */
    async introduce(id: string | null, self: GroupMember | null): Promise<string[]> {
      const problems: string[] = [];
      const members = new Map<string, GroupMember>();
      const seen = new Set([options.instanceId()]);
      await Promise.all(options.store.list().map(async (target) => {
        const { connection, message, instance } = await probeRemote(options.fetch, target);
        if (connection !== 'online') return void problems.push(`${target.label}: ${message}`);
        if (!instance) return void problems.push(`${target.label} needs an update before it can join the others`);
        if (seen.has(instance.id)) return;
        seen.add(instance.id);
        // The credential may be replaced meanwhile, but only at the address probed here.
        const call = async (method: Method, args: unknown[]) => {
          const current = find(target.id);
          if (current?.url !== target.url) throw new Error(CHANGED_ERROR);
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
    },
    select(id: string | null): void {
      if (id !== null && !find(id)) throw new Error('That instance was removed');
      show(id);
    },
  };
}
