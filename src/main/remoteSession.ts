import { randomUUID } from 'node:crypto';
import { EVENTS, INVOKE } from '@shared/ipcChannels';
import {
  normalizeRemoteLabel, normalizeRemoteUrl,
  type RemoteConnection, type RemoteInstanceDraft, type RemoteInstancesState, type RemoteTestResult,
} from '@shared/remoteInstances';
import { followRemoteEvents, probeRemote, remoteRpc, type RemoteEvents, type RemoteFetch, type RemoteTarget } from './remoteClient';
import type { StoredRemoteInstance } from './settingsStore';

type Method = keyof typeof INVOKE;

/** Status dots refresh twice a minute; each probe is one small GET per linked instance. */
export const REMOTE_PROBE_INTERVAL_MS = 30_000;

/** Methods this app answers itself while a remote instance is shown: the instance list, clipboard, browser and tray. */
const LOCAL_METHODS: ReadonlySet<Method> = new Set<Method>([
  'remoteInstances', 'saveRemoteInstance', 'removeRemoteInstance', 'testRemoteInstance', 'selectRemoteInstance',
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

export interface RemoteStore {
  list(): StoredRemoteInstance[];
  save(list: StoredRemoteInstance[]): Promise<void>;
}

export interface RemoteSessionOptions {
  store: RemoteStore;
  fetch: RemoteFetch;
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

  const find = (id: string) => options.store.list().find((r) => r.id === id);
  const state = (): RemoteInstancesState => ({
    activeId,
    instances: options.store.list().map(({ id, label, url }) => ({ id, label, url, ...(status.get(id) ?? { connection: 'unknown', error: null }) })),
  });
  const publish = () => options.emit(EVENTS.onRemoteInstances, state());
  const setStatus = (id: string, connection: RemoteConnection, error: string | null) => {
    const previous = status.get(id);
    if (previous?.connection === connection && previous.error === error) return;
    status.set(id, { connection, error });
    publish();
  };

  async function probe(target: StoredRemoteInstance): Promise<void> {
    const result = await probeRemote(options.fetch, target);
    // The shown instance's state comes from its event stream; a removed one has none.
    if (target.id !== activeId && find(target.id)) setStatus(target.id, result.connection, result.connection === 'online' ? null : result.message);
  }

  async function probeAll(): Promise<void> {
    if (probing) return;
    probing = true;
    try { await Promise.all(options.store.list().filter((r) => r.id !== activeId).map(probe)); }
    finally { probing = false; }
  }

  function show(id: string | null): void {
    events?.close();
    events = null;
    generation++;
    activeId = id;
    const target = id === null ? undefined : find(id);
    if (target) {
      const shown = generation;
      events = followRemoteEvents(options.fetch, target,
        (channel, payload) => { if (shown === generation && INSTANCE_EVENTS.has(channel)) options.emit(channel, payload); },
        (connection, error) => { if (shown === generation) setStatus(target.id, connection, error); });
    }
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
      return target ? remoteRpc(options.fetch, target, method, args) : Promise.reject(new Error('The shown instance was removed'));
    },
    async save(draft: RemoteInstanceDraft): Promise<RemoteInstancesState> {
      const list = options.store.list();
      const existing = draft.id === null ? undefined : list.find((r) => r.id === draft.id);
      if (draft.id !== null && !existing) throw new Error('That instance was removed');
      const { url, token } = targetFor(draft);
      const next: StoredRemoteInstance = { id: existing?.id ?? randomUUID(), label: normalizeRemoteLabel(draft.label), url, token };
      await options.store.save(existing ? list.map((r) => (r.id === next.id ? next : r)) : [...list, next]);
      const reconnect = next.url !== existing?.url || next.token !== existing.token;
      if (reconnect) status.delete(next.id);
      if (reconnect && next.id === activeId) show(next.id);
      else {
        publish();
        if (reconnect) void probe(next);
      }
      return state();
    },
    async remove(id: string): Promise<RemoteInstancesState> {
      await options.store.save(options.store.list().filter((r) => r.id !== id));
      status.delete(id);
      if (id === activeId) show(null);
      else publish();
      return state();
    },
    test: async (draft: RemoteInstanceDraft): Promise<RemoteTestResult> => probeRemote(options.fetch, targetFor(draft)),
    select(id: string | null): void {
      if (id !== null && !find(id)) throw new Error('That instance was removed');
      show(id);
    },
  };
}
