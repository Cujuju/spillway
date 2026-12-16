import { rm, statfs } from 'node:fs/promises';
import { dialog } from 'electron';
import type { ActivityCompactionStatus } from '@shared/ipc';
import { COMPACTION_REQUEST_SUFFIX, compactionRequiredFreeBytes, compactionSpaceWarning, formatGiB, requestCompaction } from './activityCompaction';
import { activityCompactionState, activityLog } from './activityService';
import type { StorageDestination } from './activityStorage';
import { MAX_VACUUM_FREELIST_PAGES } from './freelistVacuum';
import { activityStorage, appPaths } from './paths';
import { requestQuit } from './quit';
import { isQuitting, mainWindow } from './window';
import type { Handlers } from './ipcHandlers';

const CONFIRM_BUTTON = 0;
const CANCEL_BUTTON = 1;
let storageBusy = false;
let storageDestination: StorageDestination | undefined;
export const requestedStorageDestination = () => storageDestination;

async function moveActivityStorage(useDefault?: boolean): Promise<void> {
  if (storageBusy || storageDestination || isQuitting()) return;
  storageBusy = true;
  try {
    const storage = activityStorage();
    const window = mainWindow();
    const choose: Electron.OpenDialogOptions = {
      title: 'Choose where to create the Spillway Data folder',
      defaultPath: storage.directory,
      properties: ['openDirectory', 'createDirectory'],
    };
    const selection = useDefault === true ? undefined : window
      ? await dialog.showOpenDialog(window, choose) : await dialog.showOpenDialog(choose);
    const selected = selection?.filePaths[0];
    if (useDefault !== true && (!selected || selection?.canceled)) return;
    const destination = await storage.destination(selected ?? '', useDefault === true);
    if (!destination) return;
    const confirm: Electron.MessageBoxOptions = {
      type: 'question', buttons: ['Move and restart', 'Cancel'], defaultId: CANCEL_BUTTON, cancelId: CANCEL_BUTTON,
      title: 'Move activity data', message: 'Move activity data and restart Spillway?',
      detail: `Destination\n${destination.directory}\n\nSpillway will stop its proxy and move saved activity, captures and usage history. The window reopens when the move finishes.`,
    };
    const result = window ? await dialog.showMessageBox(window, confirm) : await dialog.showMessageBox(confirm);
    if (result.response !== CONFIRM_BUTTON || isQuitting()) return;
    storageDestination = destination;
    try { await requestQuit({ relaunch: true, confirmed: true, handoffProxy: false }); }
    catch (error) { storageDestination = undefined; throw error; }
  } finally { storageBusy = false; }
}

async function activityCompactionStatus(): Promise<ActivityCompactionStatus> {
  const space = await activityLog.call('databaseSpace');
  const { bavail, bsize } = await statfs(activityStorage().directory);
  const fileBytes = space.pageCount * space.pageSize;
  const freeBytes = space.freePages * space.pageSize;
  return {
    fileBytes, freeBytes, liveBytes: fileBytes - freeBytes,
    requiredFreeBytes: compactionRequiredFreeBytes(space), availableBytes: bavail * bsize,
    compactable: space.freePages > MAX_VACUUM_FREELIST_PAGES,
  };
}

async function compactActivityStorage(): Promise<void> {
  if (storageBusy || storageDestination || isQuitting() || activityCompactionState().state === 'compacting') return;
  storageBusy = true;
  try {
    const { compactable, requiredFreeBytes, availableBytes, freeBytes, liveBytes } = await activityCompactionStatus();
    if (!compactable) throw new Error('Spillway can reclaim the free space automatically.');
    if (availableBytes < requiredFreeBytes) throw new Error(compactionSpaceWarning(requiredFreeBytes, availableBytes));
    const window = mainWindow();
    const confirm: Electron.MessageBoxOptions = {
      type: 'question', buttons: ['Compact and restart', 'Cancel'], defaultId: CANCEL_BUTTON, cancelId: CANCEL_BUTTON,
      title: 'Compact activity data', message: 'Compact activity data and restart Spillway?',
      detail: `Spillway will reclaim about ${formatGiB(freeBytes)} by copying ${formatGiB(liveBytes)} of activity data.\n\nThe proxy keeps running. Activity waits until the copy finishes, which can take several minutes.`,
    };
    const result = window ? await dialog.showMessageBox(window, confirm) : await dialog.showMessageBox(confirm);
    if (result.response !== CONFIRM_BUTTON || isQuitting()) return;
    const file = appPaths.activityDb;
    requestCompaction(file);
    try { await requestQuit({ relaunch: true, confirmed: true }); }
    catch (error) { await rm(file + COMPACTION_REQUEST_SUFFIX, { force: true }); throw error; }
  } finally { storageBusy = false; }
}

export const storageHandlers = {
  activityStorageStatus: () => {
    const { directory, defaultDirectory } = activityStorage();
    return { directory, defaultDirectory };
  },
  moveActivityStorage,
  activityCompactionState: () => activityCompactionState(),
  activityCompactionStatus,
  compactActivityStorage,
} satisfies Partial<Handlers>;
