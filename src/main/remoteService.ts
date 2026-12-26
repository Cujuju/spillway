import { desktopMachineName } from './mobilePairing';
import { pinnedFetch, readPin } from './pinnedFetch';
import { createRemoteSession } from './remoteSession';
import { hostRuntime } from './runtime';
import { getSecrets, setRemoteInstances } from './settingsStore';
import { mainWindow, reloadMainWindow, showMainWindow, showWindowAndSend } from './window';

/** The main window's instance session; linked instances live in secrets.bin. */
export const remoteSession = createRemoteSession({
  store: { list: () => getSecrets().remoteInstances ?? [], save: setRemoteInstances },
  fetch: (url, init, pin) => (pin === undefined ? hostRuntime().fetch(url, init) : pinnedFetch(url, init, pin)),
  readPin,
  machineName: desktopMachineName,
  instanceId: () => getSecrets().webInstanceId,
  emit: (channel, payload) => mainWindow()?.webContents.send(channel, payload),
  reload: reloadMainWindow,
});

/** Leaves the linked instance the window shows, if any, which reloads the window. */
function selectLocal(): void { if (remoteSession.activeId() !== null) remoteSession.select(null); }

/** Shows this computer's own window. */
export function showLocal(): void {
  selectLocal();
  showMainWindow();
}

/** Shows a page about this computer: a linked instance's window would open its own instead. */
export function showLocalAndSend(channel: string, payload?: unknown): void {
  // The event waits for the reloaded page.
  selectLocal();
  showWindowAndSend(channel, payload);
}
