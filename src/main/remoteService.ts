import { desktopMachineName } from './mobilePairing';
import { pinnedFetch, readPin } from './pinnedFetch';
import { createRemoteSession } from './remoteSession';
import { hostRuntime } from './runtime';
import { getSecrets, setRemoteInstances } from './settingsStore';
import { mainWindow, reloadMainWindow } from './window';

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
