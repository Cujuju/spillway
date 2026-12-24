import { desktopMachineName } from './mobilePairing';
import { pinnedFetch } from './pinnedFetch';
import { createRemoteSession } from './remoteSession';
import { hostRuntime } from './runtime';
import { getSecrets, setRemoteInstances } from './settingsStore';
import { mainWindow, reloadMainWindow, showWindowAndSend } from './window';

/** The main window's instance session; linked instances live in secrets.bin. */
export const remoteSession = createRemoteSession({
  store: { list: () => getSecrets().remoteInstances ?? [], save: setRemoteInstances },
  fetch: (url, init, pin) => (pin === undefined ? hostRuntime().fetch(url, init) : pinnedFetch(url, init, pin)),
  machineName: desktopMachineName,
  instanceId: () => getSecrets().webInstanceId,
  emit: (channel, payload) => mainWindow()?.webContents.send(channel, payload),
  reload: reloadMainWindow,
});

/** Shows a page about this computer: a linked instance's window would open its own instead. */
export function showLocalAndSend(channel: string, payload?: unknown): void {
  // This reloads the window, so the event waits for the new page.
  if (remoteSession.activeId() !== null) remoteSession.select(null);
  showWindowAndSend(channel, payload);
}
