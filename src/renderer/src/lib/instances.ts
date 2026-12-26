import { createSignal } from 'solid-js';
import type { RemoteConnection, RemoteInstanceInfo, RemoteInstancesState } from '@shared/remoteInstances';

const [state, setState] = createSignal<RemoteInstancesState>({ activeId: null, instances: [], nearby: [], nearbyError: null, pairing: null });
/** Linked instances and which one this page shows. This Spillway answers these itself, even while a remote is shown. */
export const instances = state;

export const LOCAL_INSTANCE_LABEL = 'This Spillway';

/** The desktop app shows other instances, and so does headless to a signed-in browser. A desktop's web UI shows only itself. */
export const instancesSupported = () => !window.api.isWeb || window.api.webView !== undefined;

let watching = false;
/** Follows main's instance list; an event that lands first wins over the initial read. */
export function watchInstances(): void {
  // A desktop's web UI lists no instances, but does show a code to link with.
  if (watching) return;
  watching = true;
  let received = false;
  window.api.onRemoteInstances((next) => { received = true; setState(next); });
  void window.api.remoteInstances().then((next) => { if (!received) setState(next); }).catch((err) => console.error('[instances] read failed:', err));
}

export const activeInstance = (): RemoteInstanceInfo | undefined => {
  const { activeId, instances: list } = state();
  return activeId === null ? undefined : list.find((i) => i.id === activeId);
};

export const CONNECTION_LABELS: Record<RemoteConnection, string> = {
  unknown: 'Not checked',
  connecting: 'Connecting',
  online: 'Online',
  offline: 'Offline',
  unauthorized: 'Token rejected',
};

/** `status-icon` tint classes (componentSurfaces.css). */
export const CONNECTION_TONES: Record<RemoteConnection, string> = {
  unknown: 'amber',
  connecting: 'amber',
  online: 'green',
  offline: 'red',
  unauthorized: 'red',
};

/** Shows `id` (null: this app's own) once this Spillway reloads the page. */
export function showInstance(id: string | null): Promise<void> {
  return window.api.selectRemoteInstance(id);
}
