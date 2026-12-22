import { BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron';
import { INVOKE, PAGE_GENERATION, SEND } from '@shared/ipc';
import { parseWebLoginUrl } from '@shared/webAccess';
import { activityLog } from './activityService';
import { exportLoginFile, importLoginFiles } from './credentialFiles';
import { diagnosticExporter } from './diagnosticService';
import { importEvalFile, prepareEvalExportSave } from './evalService';
import { compactActivityStorage, moveActivityStorage, requestedStorageDestination } from './ipcStorage';
import { desktopMachineName } from './mobilePairing';
import { previewNotice } from './notifier';
import { PROXY_EXE_NAME } from './paths';
import { requestQuit } from './quit';
import type { GroupMember } from './remoteGroup';
import { remoteSession } from './remoteService';
import { createRpcHandlers, credentialName, OPEN_PATHS, type UiHandlers } from './rpcHandlers';
import { setAppTrayTooltip, syncLimitTrays, taskbarDark } from './tray';
import { updates } from './updater';
import { usage } from './usagePoller';
import { webService } from './webService';
import { isQuitting, mainWindow } from './window';
export { quotaContext } from './ipcActivity';
export { requestedStorageDestination } from './ipcStorage';

/** This app when introducing. It already holds a link to each of the others. */
const self = (): GroupMember => ({
  name: desktopMachineName(),
  invite: () => webService.handlers.webInvite(),
  accept: null,
});
const introduceInstances = (id: string | null) => remoteSession.introduce(id, self());

const uiHandlers: UiHandlers = {
  pickProxyExecutable: async () => {
    const w = mainWindow();
    // macOS binaries have no extension, so only Windows filters by type.
    const filters = process.platform === 'win32' ? [{ name: 'Executable', extensions: ['exe'] }] : [];
    const opts: Electron.OpenDialogOptions = { title: `Choose ${PROXY_EXE_NAME}`, properties: ['openFile'], filters };
    const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? null : (r.filePaths[0] ?? null);
  },
  openExternal: async (url) => {
    if (/^https?:\/\//.test(url)) await shell.openExternal(url);
  },
  openPath: async (which) => {
    const target = OPEN_PATHS[which]?.();
    if (!target) return;
    const error = await shell.openPath(target);
    if (which === 'activityStorage' && error) throw new Error(error);
  },
  copyText: (text) => clipboard.writeText(text),
  setLimitTrays: (images) => syncLimitTrays(images),
  setAppTooltip: (text) => setAppTrayTooltip(text),
  taskbarDark: () => taskbarDark(),
  noticePreview: () => previewNotice(),
  evalImport: async () => {
    const result = await dialog.showOpenDialog({
      title: 'Import eval cases or exported exchanges',
      properties: ['openFile'],
      filters: [{ name: 'Portable JSON Lines', extensions: ['jsonl'] }],
    });
    const filePath = result.filePaths[0];
    return result.canceled || !filePath ? [] : importEvalFile(filePath);
  },
  evalExportSave: async (token) => {
    const save = prepareEvalExportSave(token);
    const result = await dialog.showSaveDialog({
      title: 'Save reviewed eval case',
      defaultPath: 'spillway-eval.jsonl',
      filters: [{ name: 'Eval case JSON Lines', extensions: ['jsonl'] }],
    });
    return result.canceled || !result.filePath ? null : save(result.filePath);
  },
  archiveExportSave: async (id) => {
    const job = await activityLog.call('archiveExportStatus', id);
    if (job.state !== 'preview') throw new Error('Prepare a fresh export preview');
    const opts: Electron.SaveDialogOptions = {
      title: 'Save exported exchanges',
      defaultPath: 'spillway-exchanges.jsonl',
      filters: [{ name: 'Exported exchanges (JSON Lines)', extensions: ['jsonl'] }],
    };
    const w = mainWindow();
    const result = w ? await dialog.showSaveDialog(w, opts) : await dialog.showSaveDialog(opts);
    return result.canceled || !result.filePath
      ? activityLog.call('archiveExportCancel', id)
      : activityLog.call('archiveExportStart', id, result.filePath);
  },
  diagnosticPrepare: (selection) => diagnosticExporter.prepare(selection),
  diagnosticSave: (token) => diagnosticExporter.save(token),
  diagnosticDiscard: (id) => diagnosticExporter.discard(id),
  moveActivityStorage,
  compactActivityStorage,
  importCredentials: async () => {
    const result = await importLoginFiles(new Set(usage.latest()?.credentials.map((c) => c.name)));
    if (result && result.imported.length + result.replaced.length > 0) await usage.poll();
    return result;
  },
  exportCredential: (id) => exportLoginFile(credentialName(id)),
  updateStatus: () => updates.status(),
  checkForUpdates: () => updates.check(),
  downloadUpdate: () => updates.download(),
  // Quitting stops the proxy (before-quit) before the update replaces its binary.
  installUpdate: () => updates.quitAndInstall(),
  remoteInstances: () => remoteSession.state(),
  saveRemoteInstance: (draft) => remoteSession.save(draft, self()),
  removeRemoteInstance: (id) => remoteSession.remove(id),
  testRemoteInstance: (draft) => remoteSession.test(draft),
  selectRemoteInstance: (id) => remoteSession.select(id),
  linkInstance: async (link) => {
    const invite = parseWebLoginUrl(link);
    if (!invite) throw new Error('Paste a sign-in link from Settings → Instances on the other Spillway');
    const { id, label } = await remoteSession.accept(invite);
    return { label, problems: await introduceInstances(id) };
  },
  introduceInstances,
  acceptInvite: (invite) => remoteSession.accept(invite).then(() => undefined),
  ...webService.handlers,
};

const handlers = createRpcHandlers(uiHandlers);

export function registerIpc(): void {
  ipcMain.on(PAGE_GENERATION, (e) => { e.returnValue = remoteSession.generation(); });
  for (const [method, channel] of Object.entries(INVOKE) as [keyof typeof INVOKE, string][]) {
    const handler = handlers[method] as (...args: unknown[]) => unknown;
    ipcMain.handle(channel, (e, generation: unknown, ...args: unknown[]) => {
      if (requestedStorageDestination() && isQuitting()) throw new Error('Spillway is moving activity storage');
      // Other pages (the notice overlay) always use this app's own instance.
      const routed = e?.sender && e.sender === mainWindow()?.webContents ? remoteSession.route(method, args, generation) : undefined;
      return routed ?? handler(...args);
    });
  }
  remoteSession.start();
  const fromSender = (e: Electron.IpcMainEvent) => BrowserWindow.fromWebContents(e.sender);
  ipcMain.on(SEND.windowMinimize, (e) => fromSender(e)?.minimize());
  ipcMain.on(SEND.windowToggleMaximize, (e) => {
    const w = fromSender(e);
    if (w) w.isMaximized() ? w.unmaximize() : w.maximize();
  });
  ipcMain.on(SEND.windowClose, (e) => fromSender(e)?.close());
  ipcMain.on(SEND.quit, () => void requestQuit());
}
