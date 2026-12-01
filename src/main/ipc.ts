import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { thinkingTestPlan, thinkingTestRunner, thinkingTests } from './thinkingTestService';
import { evalReplay, forgetEvalExport, importEvalFile, invalidateEval, prepareEvalExport, prepareEvalReplay, saveEvalExport } from './evalService';
import type { ApiProviderList } from '@shared/apiProviders';
import { parseBuildInfo } from '@shared/buildInfo';
import { INVOKE, SEND } from '@shared/ipc';
import type { ClientId } from '@shared/types';
import { activityLog } from './activityService';
import { applyDraft, modelListKey, parseForEdit, readGroups, removeGroup, setKeyEnabled } from './apiProviders';
import { listUpstreamModels } from './upstreamModels';
import { applyClient, CLIENT_IDS, clientConfigFiles, clientStatus, undoClient } from './clientSetup';
import { runningCodexApps } from './codexProcesses';
import { checkClientDrift, clientIntent, clientMonitored, clientTarget } from './clientDriftService';
import { applyManagedPolicy, managedPolicyStatus, undoManagedPolicy } from './managedPolicy';
import { exportLoginFile, importLoginFiles } from './credentialFiles';
import { proxyConfigChanged, proxyRestartNeeded, type AppSettings } from '@shared/settings';
import { history } from './historyStore';
import { management } from './managementClient';
import { activityStorage, appPaths, PROXY_EXE_NAME } from './paths';
import { ensureUserConfigFile, readUserConfig } from './proxyLaunch';
import { deletePlugin, installPlugin, listPlugins, pluginStore, setPluginEnabled, setPluginSettings } from './plugins';
import { mobilePairingCode, mobileRevokePhone, mobileStatus, mobileTailscaleAddress, retryMobileTailcat, setMobileEnabled } from './mobileService';
import { proxy } from './proxySupervisor';
import { proxyIdentity } from './proxyIdentity';
import { requestQuit } from './quit';
import { getSettings, regenerateClientApiKey, setSettings } from './settingsStore';
import { editUserConfig } from './userConfig';
import { setAppTrayTooltip, syncLimitTrays, taskbarDark } from './tray';
import { updates } from './updater';
import { usage } from './usagePoller';
import { canaryService } from './canaryService';
import { windowStarter } from './windowStarter';
import { isQuitting, mainWindow } from './window';
import { previewNotice } from './notifier';
import { activityHandlers } from './ipcActivity';
import { archiveHandlers } from './ipcArchive';
import { requestedStorageDestination, storageHandlers } from './ipcStorage';
import type { Handlers } from './ipcHandlers';
export { quotaContext } from './ipcActivity';
export { requestedStorageDestination } from './ipcStorage';

/** Credential actions arrive by id; the management API addresses them by file name. */
function credentialName(id: string): string {
  const c = usage.latest()?.credentials.find((x) => x.id === id);
  if (!c) throw new Error('Account not found; refresh and try again');
  return c.name;
}

const keys = () => {
  const id = proxyIdentity();
  return { clientApiKey: id.clientApiKeys[0]!, managementKey: id.managementKey,
    endpoint: proxy.getStatus().endpoint || `http://127.0.0.1:${getSettings().proxy.port}`, sharedFrom: id.sharedFrom };
};

const clientStatuses = () => {
  const files = clientConfigFiles();
  return CLIENT_IDS.map((c) => ({ ...clientStatus(c, files[c], clientTarget()), monitored: clientMonitored(c) }));
};
const policyStatus = () => {
  const status = managedPolicyStatus(clientTarget());
  return status && { ...status, monitored: clientMonitored('managed-policy') };
};
/** A running Codex keeps its old URLs until restarted. */
async function setupResult(client: ClientId) {
  return { statuses: clientStatuses(), restart: client === 'codex' ? await runningCodexApps() : [] };
}
/** The id comes from the renderer; only known clients map to a file. */
function clientFile(client: ClientId): string {
  if (!CLIENT_IDS.includes(client)) throw new Error(`Unknown client ${String(client)}`);
  return clientConfigFiles()[client];
}

const REPORT_CONFIG_FAILURE = { throwOnConfigError: true };

async function applySettings(next: AppSettings): Promise<AppSettings> {
  const prev = getSettings();
  const saved = setSettings(next);
  if (prev.dashboard.refreshIntervalSeconds !== saved.dashboard.refreshIntervalSeconds) usage.start();
  if (proxy.isRunning() && proxyRestartNeeded(prev, saved)) {
    await proxy.restart(REPORT_CONFIG_FAILURE);
  } else if (proxy.isRunning() && proxyConfigChanged(prev, saved)) {
    await proxy.applyConfig();
  }
  return getSettings();
}

function listApiProviders(): ApiProviderList {
  try {
    return { groups: readGroups(parseForEdit(readUserConfig())), error: null };
  } catch (err) {
    return { groups: [], error: err instanceof Error ? err.message : String(err) };
  }
}

const OPEN_PATHS = {
  data: () => appPaths.root,
  config: () => appPaths.proxyDir,
  auths: () => proxyIdentity().authDir,
  logs: () => appPaths.captureDir,
  userConfig: () => ensureUserConfigFile(),
  activityStorage: () => activityStorage().directory,
} as const;


const handlers: Handlers = {
  evalList: () => activityLog.call('evalList'), evalGet: (id, revision) => activityLog.call('evalGet', id, revision),
  evalCreate: (trace, annotation, bodies) => activityLog.call('evalCreate', randomUUID(), trace, annotation, bodies),
  evalRevise: (id, revision, annotation) => activityLog.call('evalRevise', randomUUID(), id, revision, annotation),
  evalDelete: (id) => { invalidateEval(id); return activityLog.call('evalDelete', id); },
  evalImport: importEvalFile, evalExportPrepare: prepareEvalExport, evalExportSave: saveEvalExport, evalExportDiscard: forgetEvalExport,
  thinkingTestPlan, thinkingTests,
  thinkingTestStart: (id) => thinkingTestRunner.start(id),
  thinkingTestStatus: async (id) => { const saved = Object.values(await thinkingTests()).find((t) => t.id === id); if (!saved) throw new Error('Thinking test not available'); return saved; },
  thinkingTestCancel: (id) => thinkingTestRunner.cancel(id),
  evalReplayPrepare: prepareEvalReplay,
  evalReplayStart: (id) => evalReplay.start(id), evalReplayStatus: (id) => evalReplay.status(id), evalReplayCancel: (id) => evalReplay.cancel(id),
  ...activityHandlers,
  ...archiveHandlers,
  ...storageHandlers,
  appBuild: () => parseBuildInfo(app.getVersion(), __APP_BUILD__, null),
  getSettings: () => getSettings(),
  setSettings: (next) => applySettings(next),
  mobileStatus, mobileEnable: setMobileEnabled, mobileRetryTailcat: retryMobileTailcat, mobilePairingCode, mobileRevokePhone, mobileTailscaleAddress,
  proxyStatus: () => proxy.getStatus(),
  proxyStart: () => proxy.start(REPORT_CONFIG_FAILURE),
  proxyStop: () => proxy.stop(),
  proxyRestart: () => proxy.restart(REPORT_CONFIG_FAILURE),
  proxyKeys: () => keys(),
  regenerateClientKey: async () => {
    const { sharedFrom } = proxyIdentity();
    if (sharedFrom) throw new Error(`This build uses ${sharedFrom}'s client key; regenerate it in ${sharedFrom}`);
    await regenerateClientApiKey();
    checkClientDrift();
    if (proxy.isRunning()) await proxy.restart(REPORT_CONFIG_FAILURE);
    return keys();
  },
  proxyLogs: () => proxy.logs.all(),
  clearProxyLogs: () => proxy.logs.clear(),
  pickProxyExecutable: async () => {
    const w = mainWindow();
    // macOS binaries have no extension, so only Windows filters by type.
    const filters = process.platform === 'win32' ? [{ name: 'Executable', extensions: ['exe'] }] : [];
    const opts: Electron.OpenDialogOptions = { title: `Choose ${PROXY_EXE_NAME}`, properties: ['openFile'], filters };
    const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? null : (r.filePaths[0] ?? null);
  },
  clientSetupStatus: () => clientStatuses(),
  managementLockouts: () => management.lockouts(),
  resetManagementLockouts: async () => {
    await management.resetLockouts();
    return management.lockouts();
  },
  applyClientSetup: (client) => {
    applyClient(client, clientFile(client), clientTarget());
    clientIntent(client, true);
    return setupResult(client);
  },
  undoClientSetup: (client) => {
    undoClient(client, clientFile(client), clientTarget());
    clientIntent(client, false);
    return setupResult(client);
  },
  managedPolicyStatus: () => policyStatus(),
  applyManagedPolicy: async () => {
    await applyManagedPolicy(clientTarget());
    clientIntent('managed-policy', true);
    return policyStatus();
  },
  undoManagedPolicy: async () => {
    clientIntent('managed-policy', false);
    try {
      await undoManagedPolicy(clientTarget());
    } catch (err) {
      clientIntent('managed-policy', true);
      throw err;
    }
    checkClientDrift();
    return policyStatus();
  },
  updateStatus: () => updates.status(),
  checkForUpdates: () => updates.check(),
  downloadUpdate: () => updates.download(),
  // Quitting stops the proxy (before-quit) before the update replaces its binary.
  installUpdate: () => updates.quitAndInstall(),
  usageLatest: () => ({ snapshot: usage.latest(), error: usage.lastError }),
  usageRefresh: (credentialId) => usage.refresh(credentialId ? usage.latest()?.credentials.find((c) => c.id === credentialId)?.authIndex : undefined),
    useResetCredit: (credentialId, grantId) => {
      const credential = usage.latest()?.credentials.find((c) => c.id === credentialId);
      if (!credential) throw new Error('Account not found');
      if (credential.provider === 'claude' && (typeof grantId !== 'string' || !grantId.trim())) throw new Error('Choose a reset type first');
      return usage.useResetCredit(credential.authIndex, grantId);
  },
  canaryStatus: () => canaryService.status(), canaryRunNow: () => canaryService.runNow(),
  windowStartStatus: () => windowStarter.status(),
  usageHistory: () => history.all(),
  usageWindowSummaries: () => history.summaries(),
  usageObservedSpans: () => history.observed(),
  clearHistory: () => history.clear(),
  // The dialog opens the link: a second account for a provider needs a private window, not the signed-in browser.
  oauthStart: (target) =>
    management.startOAuth('credentialId' in target ? { name: credentialName(target.credentialId) } : { provider: target.provider }),
  oauthStatus: async (state) => {
    const status = await management.oauthStatus(state);
    if (status.status === 'ok') void usage.refresh().catch(() => usage.poll());
    return status;
  },
  oauthCancel: (state) => management.cancelOAuth(state),
  setCredentialDisabled: async (id, disabled) => {
    await management.setDisabled(credentialName(id), disabled);
    await usage.poll();
  },
  setCredentialNote: async (id, note) => {
    await management.setFields(credentialName(id), { note });
    await usage.poll();
  },
  setCredentialPriority: async (id, priority) => {
    await management.setFields(credentialName(id), { priority });
    await usage.poll();
  },
  deleteCredential: async (id) => {
    await management.deleteCredential(credentialName(id));
    await usage.poll();
  },
  importCredentials: async () => {
    const result = await importLoginFiles(new Set(usage.latest()?.credentials.map((c) => c.name)));
    if (result && result.imported.length + result.replaced.length > 0) await usage.poll();
    return result;
  },
  exportCredential: (id) => exportLoginFile(credentialName(id)),
  renewCredentials: async (id) => {
    const result = await management.renewCredentials(id ? credentialName(id) : undefined);
    await usage.poll();
    return result;
  },
  credentialModels: (id) => management.credentialModels(credentialName(id)),
  plugins: () => listPlugins(),
  pluginStore, installPlugin, setPluginEnabled, setPluginSettings, deletePlugin,
  apiProviders: () => listApiProviders(),
  setApiKeyEnabled: async (family, name, id, enabled) => readGroups(await editUserConfig((doc) => setKeyEnabled(doc, family, name, id, enabled))),
  saveApiProvider: async (draft, target) => readGroups(await editUserConfig((doc) => applyDraft(doc, draft, target))),
  deleteApiProvider: async (family, name) => readGroups(await editUserConfig((doc) => removeGroup(doc, family, name))),
  upstreamModels: (request) => listUpstreamModels(request, (t) => modelListKey(parseForEdit(readUserConfig()), t.family, t.name)),
  setLimitTrays: (images) => syncLimitTrays(images),
  setAppTooltip: (text) => setAppTrayTooltip(text),
  taskbarDark: () => taskbarDark(),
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
  noticePreview: () => previewNotice(),
};

export function registerIpc(): void {
  for (const [method, channel] of Object.entries(INVOKE) as [keyof typeof INVOKE, string][]) {
    const handler = handlers[method] as (...args: unknown[]) => unknown;
    ipcMain.handle(channel, (_e, ...args: unknown[]) => {
      if (requestedStorageDestination() && isQuitting()) throw new Error('Spillway is moving activity storage');
      return handler(...args);
    });
  }
  const fromSender = (e: Electron.IpcMainEvent) => BrowserWindow.fromWebContents(e.sender);
  ipcMain.on(SEND.windowMinimize, (e) => fromSender(e)?.minimize());
  ipcMain.on(SEND.windowToggleMaximize, (e) => {
    const w = fromSender(e);
    if (w) w.isMaximized() ? w.unmaximize() : w.maximize();
  });
  ipcMain.on(SEND.windowClose, (e) => fromSender(e)?.close());
  ipcMain.on(SEND.quit, () => void requestQuit());
}
