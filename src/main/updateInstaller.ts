import { powerMonitor } from 'electron';
import { getSettings, onSettingsChange } from './settingsStore';
import { nextInstallAt } from './updateSchedule';
import { updates } from './updater';
import { isQuitting } from './window';

/** Applies ready updates according to the current install mode. */
export function startUpdateInstaller(): void {
  let timer: NodeJS.Timeout | null = null;
  let target: number | null = null;

  const clear = (): void => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  /** Installing relaunches the app, so a quit already under way stays a quit. */
  const install = (): void => {
    if (!isQuitting()) updates.quitAndInstall();
  };
  const arm = (): void => {
    clear();
    if (target === null) return;
    if (target <= Date.now()) install();
    else timer = setTimeout(install, target - Date.now());
  };
  const sync = (): void => {
    clear();
    target = null;
    if (updates.status().state !== 'ready') return;
    const { autoInstall, installMinute } = getSettings().updates;
    if (autoInstall === 'now') install();
    if (autoInstall === 'scheduled') {
      target = nextInstallAt(installMinute, new Date());
      arm();
    }
  };

  updates.on('status', sync);
  onSettingsChange((next, prev) => {
    if (next.updates.autoInstall === prev.updates.autoInstall && next.updates.installMinute === prev.updates.installMinute) return;
    sync();
    if (prev.updates.autoInstall === 'off' && next.updates.autoInstall !== 'off' && updates.status().state === 'available') void updates.download();
  });
  powerMonitor.on('resume', arm);
  sync();
}
