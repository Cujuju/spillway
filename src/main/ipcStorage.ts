import { rm } from 'node:fs/promises';
import { dialog } from 'electron';
import { COMPACTION_REQUEST_SUFFIX, compactionSpaceWarning, formatSize, requestCompaction } from './activityCompaction';
import { activityCompactionState } from './activityService';
import type { StorageDestination } from './activityStorage';
import { activityStorage, appPaths } from './paths';
import { requestQuit } from './quit';
import { activityCompactionStatus } from './rpcHandlers';
import { isQuitting, mainWindow } from './window';

const CONFIRM_BUTTON = 0;
const CANCEL_BUTTON = 1;
let storageBusy = false;
let storageDestination: StorageDestination | undefined;
export const requestedStorageDestination = () => storageDestination;

/** The writer can't stop while it compacts, so a restart would miss its deadline. */
const busy = () => storageBusy || !!storageDestination || isQuitting() || activityCompactionState().state === 'compacting';

export async function moveActivityStorage(useDefault?: boolean): Promise<void> {
  if (busy()) return;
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

export async function compactActivityStorage(): Promise<void> {
  if (busy()) return;
  storageBusy = true;
  try {
    const { compactable, requiredFreeBytes, availableBytes, freeBytes, liveBytes } = await activityCompactionStatus();
    if (!compactable) throw new Error('Spillway can reclaim the free space automatically.');
    if (availableBytes < requiredFreeBytes) throw new Error(compactionSpaceWarning(requiredFreeBytes, availableBytes));
    const window = mainWindow();
    const confirm: Electron.MessageBoxOptions = {
      type: 'question', buttons: ['Compact and restart', 'Cancel'], defaultId: CANCEL_BUTTON, cancelId: CANCEL_BUTTON,
      title: 'Compact activity data', message: 'Compact activity data and restart Spillway?',
      detail: `Spillway will reclaim about ${formatSize(freeBytes)} by copying ${formatSize(liveBytes)} of activity data.\n\nThe proxy keeps running. Activity waits until the copy finishes, which can take several minutes.`,
    };
    const result = window ? await dialog.showMessageBox(window, confirm) : await dialog.showMessageBox(confirm);
    if (result.response !== CONFIRM_BUTTON || isQuitting()) return;
    const file = appPaths.activityDb;
    requestCompaction(file);
    try { await requestQuit({ relaunch: true, confirmed: true }); }
    catch (error) { await rm(file + COMPACTION_REQUEST_SUFFIX, { force: true }); throw error; }
  } finally { storageBusy = false; }
}
