import { randomUUID } from 'node:crypto';
import { EVENTS } from '@shared/ipcChannels';
import type { RemoteInstancesState } from '@shared/remoteInstances';
import { followRemoteEvents, type RemoteEvents } from './remoteClient';
import { createRemoteHub, type Method, type RemoteHub, type RemoteHubOptions } from './remoteHub';
import { REMOVED_ERROR } from './remoteLinks';

export { REMOTE_PROBE_INTERVAL_MS } from './remoteHub';

/** Methods this app answers itself while a remote instance is shown: the instance list, clipboard, browser and tray. */
const LOCAL_METHODS: ReadonlySet<Method> = new Set<Method>([
  'remoteInstances', 'saveRemoteInstance', 'removeRemoteInstance', 'testRemoteInstance', 'selectRemoteInstance',
  'linkInstance', 'introduceInstances', 'askNearby', 'linkNearby', 'cancelNearby', 'dismissPairing', 'acceptInvite', 'searchNearby', 'webFirewall', 'allowWebFirewall',
  'openExternal', 'copyText', 'taskbarDark', 'setLimitTrays', 'setAppTooltip',
]);
/** The tray shows this app's own limits; while a remote is shown they keep their last local values. */
const TRAY_METHODS: ReadonlySet<Method> = new Set<Method>(['setLimitTrays', 'setAppTooltip']);
/** This window's and OS's own events. Every other channel comes from the shown instance only. */
const LOCAL_EVENTS: ReadonlySet<string> = new Set<string>([
  EVENTS.onMaximized, EVENTS.onOpenSettings, EVENTS.onOpenProxy, EVENTS.onTaskbarDark, EVENTS.onRemoteInstances, EVENTS.onResync,
]);
const INSTANCE_EVENTS: ReadonlySet<string> = new Set<string>(Object.values(EVENTS).filter((channel) => !LOCAL_EVENTS.has(channel)));

export const STALE_PAGE_ERROR = 'Spillway switched instances; this view is reloading';

export interface RemoteViewOptions {
  /** Sends one event to the pages of this view. */
  emit(channel: string, payload: unknown): void;
  /** Reloads those pages, so their state and subscriptions start over against the shown instance. */
  reload(): void;
  /** Whether a page is open now. Without one, the shown instance's events aren't followed until `watch(true)`. */
  watching: boolean;
}

export type RemoteView = ReturnType<typeof createRemoteView>;

/** Which instance one window or browser session shows. Pages are bound to their load's generation, so a pre-switch page never reaches the new instance. */
export function createRemoteView(hub: RemoteHub, options: RemoteViewOptions) {
  let activeId: string | null = null;
  let { watching } = options;
  let events: RemoteEvents | null = null;
  let switches = 0;
  /** Stream connections since the shown page loaded; events between two of them were missed. */
  let connects = 0;
  // Unique across views, so a tab left over from an ended browser session never matches the next one's.
  const viewId = randomUUID();
  const generation = () => `${viewId}:${switches}`;

  const state = (): RemoteInstancesState => ({ activeId, ...hub.state() });
  const publish = () => { if (watching) options.emit(EVENTS.onRemoteInstances, state()); };

  function openEvents(): void {
    events?.close();
    events = null;
    const target = activeId === null ? undefined : hub.find(activeId);
    // The next page to open reads everything.
    if (!watching) connects = 0;
    if (!watching || !target) return;
    let current = true;
    const stream = followRemoteEvents(hub.fetch, () => hub.find(target.id) ?? target,
      (channel, payload) => { if (current && INSTANCE_EVENTS.has(channel)) options.emit(channel, payload); },
      (connection, error) => {
        if (!current) return;
        if (connection === 'connecting') connects++;
        // Open Activity reports follow resets, not the store's catching up.
        if (connection === 'online' && connects > 1) for (const channel of [EVENTS.onResync, EVENTS.onActivityReset]) options.emit(channel, undefined);
        hub.streamState(target.id, connection, error);
      });
    events = { close: () => { current = false; stream.close(); } };
  }

  function show(id: string | null): void {
    switches++;
    connects = 0;
    activeId = id;
    openEvents();
    publish();
    options.reload();
  }

  const leave = hub.join({ activeId: () => activeId, streaming: () => events !== null, reconnect: openEvents, show, changed: publish });

  return {
    /** The generation a page loading now is bound to. */
    generation,
    activeId: () => activeId,
    state,
    /** Called for each page that opens, which may have missed changes while disconnected. */
    watch(on: boolean): void {
      if (on !== watching) {
        watching = on;
        openEvents();
      }
      publish();
    },
    dispose(): void {
      leave();
      events?.close();
      events = null;
    },
    /** Whether a local event reaches the pages: not while a remote instance is shown, unless it is their own. */
    passesLocalEvent: (channel: string) => activeId === null || !INSTANCE_EVENTS.has(channel),
    /**
     * Routes one invoke from a page. Undefined: answer it locally.
     * Rejects calls from a page loaded before the last switch.
     */
    route(method: Method, args: unknown[], pageGeneration: unknown): Promise<unknown> | undefined {
      if (pageGeneration !== generation()) return Promise.reject(new Error(STALE_PAGE_ERROR));
      if (LOCAL_METHODS.has(method)) return activeId !== null && TRAY_METHODS.has(method) ? Promise.resolve(undefined) : undefined;
      return activeId === null ? undefined : hub.call(activeId, method, args);
    },
    select(id: string | null): void {
      if (id !== null && !hub.find(id)) throw new Error(REMOVED_ERROR);
      show(id);
    },
  };
}

export type RemoteSessionOptions = RemoteHubOptions & Omit<RemoteViewOptions, 'watching'>;

export type RemoteSession = ReturnType<typeof createRemoteSession>;

/** The desktop app's linked instances, with its one main window as their only viewer. */
export function createRemoteSession(options: RemoteSessionOptions) {
  const hub = createRemoteHub(options);
  const view = createRemoteView(hub, { emit: options.emit, reload: options.reload, watching: true });
  return {
    ...hub,
    ...view,
    async remove(id: string): Promise<RemoteInstancesState> {
      await hub.remove(id);
      return view.state();
    },
    dispose(): void {
      hub.dispose();
      view.dispose();
    },
  };
}
