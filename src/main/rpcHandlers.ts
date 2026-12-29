import { randomUUID } from 'node:crypto';
import { statfs } from 'node:fs/promises';
import type { ApiProviderList } from '@shared/apiProviders';
import { parseBuildInfo } from '@shared/buildInfo';
import type { ActivityCompactionStatus } from '@shared/ipc';
import type { AppSettings } from '@shared/settings';
import { remoteOAuthFlow, type ClientId } from '@shared/types';
import { compactionRequiredFreeBytes } from './activityCompaction';
import { activityCompactionState, activityLog } from './activityService';
import { applyDraft, modelListKey, parseForEdit, readGroups, removeGroup, setKeyEnabled } from './apiProviders';
import { canaryService } from './canaryService';
import { checkClientDrift, clientIntent, clientMonitored, clientTarget } from './clientDriftService';
import { applyClient, CLIENT_IDS, clientConfigFiles, clientStatus, undoClient } from './clientSetup';
import { runningCodexApps } from './codexProcesses';
import { earlyResets } from './earlyResetStore';
import { evalReplay, forgetEvalExport, invalidateEval, prepareEvalExport, prepareEvalReplay } from './evalService';
import { MAX_VACUUM_FREELIST_PAGES } from './freelistVacuum';
import { activityRead } from './historyService';
import { history } from './historyStore';
import { activityHandlers } from './ipcActivity';
import { archiveHandlers } from './ipcArchive';
import type { Handlers } from './ipcHandlers';
import { applyManagedPolicy, managedPolicyStatus, undoManagedPolicy } from './managedPolicy';
import { management } from './managementClient';
import { parseOAuthCallbackInput } from './oauthCallbackInput';
import { mobilePairingCode, mobileRevokePhone, mobileStatus, mobileTailscaleAddress, retryMobileTailcat, setMobileEnabled } from './mobileService';
import { activityStorage, appPaths } from './paths';
import { deletePlugin, installPlugin, listPlugins, pluginStore, setPluginEnabled, setPluginSettings } from './plugins';
import { proxyIdentity } from './proxyIdentity';
import { ensureUserConfigFile, readUserConfig } from './proxyLaunch';
import { proxy } from './proxySupervisor';
import { hostRuntime } from './runtime';
import { getSettings, regenerateClientApiKey, setSettings } from './settingsStore';
import { thinkingContextLoad, thinkingContextDelete, thinkingTestPlan, thinkingTestRunner, thinkingTests } from './thinkingTestService';
import { listUpstreamModels } from './upstreamModels';
import { usage } from './usagePoller';
import { editUserConfig } from './userConfig';
import { windowStarter } from './windowStarter';

export type UiHandlers = Pick<
  Handlers,
  | 'pickProxyExecutable'
  | 'mobileAllowLanFirewall'
  | 'openExternal'
  | 'openPath'
  | 'copyText'
  | 'setLimitTrays'
  | 'setAppTooltip'
  | 'taskbarDark'
  | 'noticePreview'
  | 'evalImport'
  | 'evalExportSave'
  | 'archiveExportSave'
  | 'diagnosticPrepare'
  | 'diagnosticSave'
  | 'diagnosticDiscard'
  | 'moveActivityStorage'
  | 'compactActivityStorage'
  | 'importCredentials'
  | 'exportCredential'
  | 'updateStatus'
  | 'checkForUpdates'
  | 'downloadUpdate'
  | 'installUpdate'
  | 'remoteInstances'
  | 'saveRemoteInstance'
  | 'removeRemoteInstance'
  | 'testRemoteInstance'
  | 'selectRemoteInstance'
  | 'linkInstance'
  | 'introduceInstances'
  | 'askNearby'
  | 'linkNearby'
  | 'cancelNearby'
  | 'dismissPairing'
  | 'searchNearby'
  | 'webFirewall'
  | 'allowWebFirewall'
  | 'acceptInvite'
  | 'webAccess'
  | 'webInvite'
  | 'rotateWebToken'
  | 'removeWebLink'
>;

export const OPEN_PATHS = {
  data: () => appPaths.root,
  config: () => appPaths.proxyDir,
  auths: () => proxyIdentity().authDir,
  logs: () => appPaths.captureDir,
  userConfig: () => ensureUserConfigFile(),
  activityStorage: () => activityStorage().directory,
} as const;

/** Credential actions arrive by id; the management API addresses them by file name. */
export function credentialName(id: string): string {
  const c = usage.latest()?.credentials.find((x) => x.id === id);
  if (!c) throw new Error('Account not found; refresh and try again');
  return c.name;
}

export async function activityCompactionStatus(): Promise<ActivityCompactionStatus> {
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
  await proxy.syncSettings(prev, saved, REPORT_CONFIG_FAILURE);
  return getSettings();
}

function listApiProviders(): ApiProviderList {
  try {
    return { groups: readGroups(parseForEdit(readUserConfig())), error: null };
  } catch (err) {
    return { groups: [], error: err instanceof Error ? err.message : String(err) };
  }
}

/** Builds the complete transport-agnostic RPC handler table with desktop UI callbacks injected. */
export function createRpcHandlers(ui: UiHandlers): Handlers {
  return {
    ...ui,
    ...activityHandlers,
    ...archiveHandlers,
    activityStorageStatus: () => {
      const { directory, defaultDirectory } = activityStorage();
      return { directory, defaultDirectory };
    },
    activityCompactionState: () => activityCompactionState(),
    activityCompactionStatus,
    evalList: () => activityRead('evalList'),
    evalGet: (id, revision) => activityLog.call('evalGet', id, revision),
    evalCreate: (trace, annotation, bodies) => activityLog.call('evalCreate', randomUUID(), trace, annotation, bodies),
    evalRevise: (id, revision, annotation) => activityLog.call('evalRevise', randomUUID(), id, revision, annotation),
    evalDelete: (id) => { invalidateEval(id); return activityLog.call('evalDelete', id); },
    evalExportPrepare: prepareEvalExport,
    evalExportDiscard: forgetEvalExport,
    thinkingTestPlan,
    thinkingTests,
    thinkingContextPrepare: (id, selections) => thinkingTestRunner.prepareContext(id, selections),
    thinkingContextList: () => activityLog.call('contextList'),
    thinkingContextLoad,
    thinkingContextDelete,
    thinkingTestStart: (id, options) => thinkingTestRunner.start(id, options),
    thinkingTestStatus: async (id) => { const saved = Object.values(await thinkingTests()).find((t) => t.id === id); if (!saved) throw new Error('Thinking test not available'); return saved; },
    thinkingTestReplies: (id, index) => thinkingTestRunner.replies(id, index),
    thinkingTestCancel: (id) => thinkingTestRunner.cancel(id),
    evalReplayPrepare: prepareEvalReplay,
    evalReplayStart: (id) => evalReplay.start(id),
    evalReplayStatus: (id) => evalReplay.status(id),
    evalReplayCancel: (id) => evalReplay.cancel(id),
    appBuild: () => parseBuildInfo(hostRuntime().appVersion(), __APP_BUILD__, null),
    getSettings: () => getSettings(),
    setSettings: (next) => applySettings(next),
    detectedEarlyResets: () => earlyResets.detected(usage.latest(), history.all()),
    earlyResetRecords: () => earlyResets.records(),
    recordEarlyResets: (entries, propagate) => earlyResets.record(entries, { propagate }),
    earlyResetDismissals: () => earlyResets.list(),
    dismissEarlyResets: (entries, propagate) => earlyResets.dismiss(entries, usage.latest()?.credentials ?? [], { propagate }),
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
    usageLatest: () => ({ snapshot: usage.latest(), error: usage.lastError }),
    usageRefresh: (credentialId) => usage.refresh(credentialId ? usage.latest()?.credentials.find((c) => c.id === credentialId)?.authIndex : undefined),
    useResetCredit: (credentialId, grantId) => {
      const credential = usage.latest()?.credentials.find((c) => c.id === credentialId);
      if (!credential) throw new Error('Account not found');
      return usage.useResetCredit(credential.authIndex, grantId);
    },
    canaryStatus: () => canaryService.status(),
    canaryRunNow: () => canaryService.runNow(),
    windowStartStatus: () => windowStarter.status(),
    usageHistory: () => history.all(),
    usageWindowSummaries: () => history.summaries(),
    usageObservedSpans: () => history.observed(),
    clearHistory: () => history.clear(),
    // The dialog opens the link: a second account for a provider needs a private window, not the signed-in browser.
    oauthStart: async (target) => {
      const start = await management.startOAuth(
        target.credentialId ? { name: credentialName(target.credentialId) } : { provider: target.provider },
        target.remote ? remoteOAuthFlow(target.provider) : undefined,
      );
      if (start.flow === 'complete') void usage.refresh().catch(() => usage.poll());
      return start;
    },
    oauthStatus: async (state) => {
      const status = await management.oauthStatus(state);
      if (status.status === 'ok') void usage.refresh().catch(() => usage.poll());
      return status;
    },
    oauthCancel: (state) => management.cancelOAuth(state),
    oauthSubmitCallback: (state, input) => management.submitOAuthCallback(parseOAuthCallbackInput(state, input)),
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
  };
}
