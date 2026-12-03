import { dialog } from 'electron';
import type { StorageDestination } from './activityStorage';
import { activityStorage } from './paths';
import { requestQuit } from './quit';
import { isQuitting, mainWindow } from './window';
import type { Handlers } from './ipcHandlers';

let movingStorage = false;
let storageDestination: StorageDestination | undefined;
export const requestedStorageDestination = () => storageDestination;

async function moveActivityStorage(useDefault?: boolean): Promise<void> {
  if (movingStorage || storageDestination || isQuitting()) return;
  movingStorage = true;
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
      type: 'question', buttons: ['Move and restart', 'Cancel'], defaultId: 1, cancelId: 1,
      title: 'Move activity data', message: 'Move activity data and restart Spillway?',
      detail: `Destination\n${destination.directory}\n\nSpillway will stop its proxy and move saved activity, captures and usage history. The window reopens when the move finishes.`,
    };
    const result = window ? await dialog.showMessageBox(window, confirm) : await dialog.showMessageBox(confirm);
    if (result.response !== 0 || isQuitting()) return;
    storageDestination = destination;
    try { await requestQuit({ relaunch: true, confirmed: true, handoffProxy: false }); }
    catch (error) { storageDestination = undefined; throw error; }
  } finally { movingStorage = false; }
}

export const storageHandlers = {
  activityStorageStatus: () => {
    const { directory, defaultDirectory } = activityStorage();
    return { directory, defaultDirectory };
  },
  moveActivityStorage,
} satisfies Partial<Handlers>;
