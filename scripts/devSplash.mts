// Dev launcher splash (scripts/devLaunch.mts): runs unbuilt under Electron before any build finishes.
import { app } from 'electron';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { appIdentity } from '../src/shared/app.ts';
import {
  DEV_LAUNCH_ENV,
  devLaunchTimeline,
  isDevStepMessage,
  parseDevLaunch,
  type DevSplashWindowMessage,
} from '../src/main/devLaunch.ts';
import { openSplashWindow, type SplashWindow } from '../src/main/splashWindow.ts';

const launch = parseDevLaunch(process.env[DEV_LAUNCH_ENV]);
if (!launch) {
  console.error(`[dev-splash] ${DEV_LAUNCH_ENV} missing or malformed; exiting`);
  app.exit(1);
} else {
  const root = path.resolve(import.meta.dirname, '..');
  const { id, name } = appIdentity(true);
  // Read the real dev profile for theme and last timeline without opening it as this process's userData.
  const profileDir = path.join(app.getPath('appData'), name);
  const passedUserData = app.commandLine.getSwitchValue('user-data-dir');
  const ownedUserData = passedUserData ? null : mkdtempSync(path.join(tmpdir(), 'spillway-dev-splash-'));
  app.setPath('userData', passedUserData || ownedUserData!);
  if (ownedUserData) {
    process.on('exit', () => {
      try { rmSync(ownedUserData, { recursive: true, force: true }); } catch { /* Best-effort temp cleanup. */ }
    });
  }
  // Share one Windows taskbar button with the Spillway Dev app that replaces this window.
  if (process.platform === 'win32') app.setAppUserModelId(id);

  let splash: SplashWindow | null = null;
  process.on('message', (message: unknown) => {
    if (!isDevStepMessage(message)) return;
    launch.done[message.id] = message.at;
    splash?.progress(devLaunchTimeline(launch));
  });

  void app.whenReady().then(() => {
    const icon = path.join(root, 'resources', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
    const shown = openSplashWindow({
      splashDir: path.join(root, 'resources', 'splash'),
      profileDir,
      mode: 'dev',
      startAt: launch.start,
      icon,
      appName: name,
      onShown: () => {
        const message: DevSplashWindowMessage = { type: 'spillway:dev-splash-window', id: shown.window.getMediaSourceId() };
        process.send?.(message);
      },
    });
    splash = shown;
    splash.progress(devLaunchTimeline(launch));
  });

  app.on('window-all-closed', () => app.quit());
  process.on('disconnect', () => app.quit());
}
