import { app, net, powerMonitor, safeStorage } from 'electron';
import path from 'node:path';
import { setHostRuntime, type HostRuntime } from './runtime';

/** Creates the Electron desktop implementation of HostRuntime. */
export function createElectronRuntime(): HostRuntime {
  return {
    userDataDir: () => app.getPath('userData'),
    appDataDir: () => app.getPath('appData'),
    isPackaged: () => app.isPackaged,
    isReady: () => app.isReady(),
    appVersion: () => app.getVersion(),
    appPath: () => app.getAppPath(),
    resourcesPath: () => process.resourcesPath,
    systemLocale: () => app.getSystemLocale(),
    cliSwitch: (name) => app.commandLine.getSwitchValue(name) || null,
    hasCliSwitch: (name) => app.commandLine.hasSwitch(name),
    fetch: (url, init) => net.fetch(url, init),
    secrets: {
      isEncryptionAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
      encrypt: (text) => safeStorage.encryptStringAsync(text),
      decrypt: (buf) => safeStorage.decryptStringAsync(buf),
    },
    capabilities: {
      dialogs: true,
      tray: true,
      shell: true,
      clipboard: true,
      windowChrome: true,
      powerMonitor: true,
    },
    onResume(cb) {
      powerMonitor.on('resume', cb);
      return () => { powerMonitor.off('resume', cb); };
    },
  };
}

/** Applies any `--user-data-dir` override and registers the Electron runtime as active. */
export function installElectronRuntime(): HostRuntime {
  const userDataOverride = app.commandLine.getSwitchValue('user-data-dir');
  if (userDataOverride) app.setPath('userData', path.resolve(userDataOverride));
  const runtime = createElectronRuntime();
  setHostRuntime(runtime);
  return runtime;
}
