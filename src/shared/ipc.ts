import type { ActiveEarlyReset, EarlyResetDismissal, EarlyResetDismissalInput, RecordedEarlyReset } from './earlyResets';
import type { MobileLanFirewall, MobilePairingCode, MobileServerStatus, MobileTransport } from './mobileCompanion';
import type { HourCycle } from './timeFormat';
import type { WebAccess, WebInvite } from './webAccess';
import type { RemoteInstanceDraft, RemoteInstancesState, RemoteLinkResult, RemoteSaveResult, RemoteTestResult } from './remoteInstances';
export interface ArchiveMigrationState { state: 'idle' | 'migrating'; done: number; total: number }
export interface ActivityCompactionState {
  state: 'idle' | 'compacting' | 'done' | 'skipped' | 'failed';
  done: number;
  total: number;
  beforeBytes: number;
  afterBytes: number;
  message: string | null;
}
export interface ActivityCompactionStatus {
  fileBytes: number;
  freeBytes: number;
  liveBytes: number;
  requiredFreeBytes: number;
  availableBytes: number;
  compactable: boolean;
}
export interface ActivityImportState { state: 'idle' | 'importing'; filesDone: number; filesTotal: number; recordsImported: number; error: string | null }
import type { ArchiveDetail, ArchivePolicy, ArchiveStatus } from './archive';
import type { ArchiveExportJob, ArchiveExportOptions } from './archiveExport';
import type { EvalAnnotation, EvalCase, EvalCaseSummary, EvalExportPreview, EvalReplayPreview, EvalReplayResult } from './evalCase';
import type { ClickHouseConfig, ClickHouseCredentials, ClickHouseStatus } from './clickhouse';
import type { TraceQuery, TracePage, TraceAttemptQuery, TraceAttemptPage } from './sessionTrace';
import type { ApiKeyFamily, ApiProviderDraft, ApiProviderGroup, ApiProviderList, ApiProviderTarget, UpstreamModelsRequest } from './apiProviders';
import type { PluginList, PluginSettingsResult, PluginSettingValue, StorePlugin } from './plugins';
import type { ActivityScope } from './activityScope';
import type { OlderBuckets, OlderRead } from './activityOlder';
import type { ThinkingQuery, ThinkingReport } from './thinking';
import type { CompareQuery, CompareReport } from './activityCompare';
import type { PlanMeasurements, PlanMeasurementsMode } from './planValue';
import type { QuotaWindowSummary } from './quotaValue';
import type { WasteQuery, WasteReport } from './activityWaste';
import type { BuildInfo } from './buildInfo';
import type { DiagnosticPreview, DiagnosticSaveResult, DiagnosticSelection } from './diagnosticBundle';
import type { DriftQuery, DriftReport } from './drift';
import type { RateLimitHealthReport } from './rateLimitHealth';
import type { ContextCaseSummary, ContextSelection, ContextStart, PromptReplies, TestPlanRequest, TestPlan, ThinkingTest } from './thinkingTest';
import type { CanaryResult, CanaryStatus } from './canary';
import type { AppSettings } from './settings';
import type { PriceCatalogState } from './modelPrices';
import type {
  ActivityBucketDelta, ActivityBucketSnapshot, ActivityDaySummary, ActivityDayTotal, ActivityPage, ActivityPageQuery, ClientId, CredentialImportResult, CredentialModel, CredentialRenewResult,ClientSetupResult, ClientSetupStatus, HistorySample, ManagementLockout, LogLine, OAuthStart, ObservedSpan, OAuthStatus, OAuthTarget, ProxyCoverage, ProxyKeys, ProxyStatus, ResetCreditOutcome, StoredActivityEvent, UpdateStatus, UsageSnapshot, WindowStartStatus, WindowSummary,
} from './types';
import type { ManagedPolicyStatus } from './types';

export const NOTICE_OVERLAY_ARG = '--spillway-notice-overlay';

/** Renderer-callable API exposed by the preload as `window.api`. */
export interface DesktopApi {
  evalList(): Promise<EvalCaseSummary[]>;
  evalGet(id: string, revision?: number): Promise<EvalCase>;
  evalCreate(traceId: string, annotation: EvalAnnotation, includeBodies: boolean): Promise<EvalCase>;
  evalRevise(id: string, revision: number, annotation: EvalAnnotation): Promise<EvalCase>;
  evalDelete(id: string): Promise<void>;
  evalImport(): Promise<EvalCaseSummary[]>;
  evalExportPrepare(id: string, revision: number, includeBodies: boolean): Promise<EvalExportPreview>;
  evalExportSave(token: string): Promise<string | null>;
  evalExportDiscard(): Promise<void>;
  thinkingTestPlan(req: TestPlanRequest): Promise<TestPlan | null>;
  thinkingContextPrepare(planId: string, selections: ContextSelection[]): Promise<TestPlan>;
  thinkingContextList(): Promise<ContextCaseSummary[]>;
  thinkingContextLoad(id: string, revision: number): Promise<TestPlan>;
  thinkingContextDelete(id: string): Promise<void>;
  thinkingTestStart(planId: string, options?: ContextStart): Promise<ThinkingTest>;
  thinkingTestStatus(id: string): Promise<ThinkingTest>;
  thinkingTestReplies(id: string, index: number): Promise<PromptReplies | null>;
  thinkingTestCancel(id: string): Promise<void>;
  /** Latest test per setting, retained across restarts. */
  thinkingTests(): Promise<Record<string, ThinkingTest>>;
  evalReplayPrepare(id: string, revision: number): Promise<EvalReplayPreview>;
  evalReplayStart(id: string): Promise<EvalReplayResult>;
  evalReplayStatus(id: string): Promise<EvalReplayResult>;
  evalReplayCancel(id: string): Promise<void>;
  archiveExportPrepare(options: ArchiveExportOptions): Promise<ArchiveExportJob>;
  archiveExportStatus(id: string): Promise<ArchiveExportJob>;
  /** Native save dialog; the renderer cannot supply an output path. */
  archiveExportSave(id: string): Promise<ArchiveExportJob>;
  archiveExportCancel(id: string): Promise<ArchiveExportJob>;
  clickhouseStatus(): Promise<ClickHouseStatus>;
  clickhouseSave(config: ClickHouseConfig, credentials?: ClickHouseCredentials | null): Promise<ClickHouseStatus>;
  clickhouseDiagnose(create: boolean): Promise<string>;
  clickhouseRetry(): Promise<void>;
  clickhouseClear(): Promise<void>;
  clickhouseCancel(): Promise<void>;
  diagnosticPrepare(selection: DiagnosticSelection): Promise<DiagnosticPreview>;
  diagnosticSave(token: string): Promise<DiagnosticSaveResult>;
  diagnosticDiscard(tokenOrOperationId: string): Promise<void>;
  archiveDetail(traceId: string): Promise<ArchiveDetail | null>;
  archiveStatus(): Promise<ArchiveStatus & { syncError: string | null; syncLagAt: string | null }>;
  /** Portable export cleanup problem, if any; separate so storage status never waits on the writer worker. */
  archiveExportWarning(): Promise<string | null>;
  archivePolicy(policy: ArchivePolicy): Promise<ArchiveStatus>;
  archiveClear(): Promise<void>;
  driftQuery(query: DriftQuery): Promise<DriftReport>;
  canaryStatus(): Promise<CanaryStatus>;
  canaryRunNow(): Promise<CanaryStatus>;
  canaryResults(query: { from: string; to: string }): Promise<CanaryResult[]>;
  onCanaryChange(cb: (s: CanaryStatus) => void): () => void;
  traceQuery(query: TraceQuery): Promise<TracePage>;
  traceAttempts(query: TraceAttemptQuery): Promise<TraceAttemptPage>;
  platform: string;
  noticeOverlaySupported: boolean;
  /** True when running in a browser against a Spillway's web server instead of Electron. */
  isWeb?: boolean;
  /** In a browser signed in to a Spillway that can show others: which one this page shows (null: the one serving it). */
  webView?: { shown: string | null };
  /** OS clock setting (src/shared/timeFormat.ts). */
  hourCycle: HourCycle;

  /** Spillway's own version and build. */
  appBuild(): Promise<BuildInfo>;
  /** Downloaded catalog prices; the renderer installs them before it prices anything. */
  priceCatalog(): Promise<PriceCatalogState>;
  getSettings(): Promise<AppSettings>;
  setSettings(next: AppSettings): Promise<AppSettings>;

  mobileStatus(): Promise<MobileServerStatus>;
  mobileRetryTailcat(): Promise<MobileServerStatus>;
  mobileAllowLanFirewall(): Promise<MobileServerStatus>;
  mobileEnable(enabled: boolean): Promise<MobileServerStatus>;
  mobilePairingCode(transport: Exclude<MobileTransport, 'simulator'>, origin?: string): Promise<MobilePairingCode>;
  mobileTailscaleAddress(): Promise<string | null>;
  mobileRevokePhone(id: string | null): Promise<MobileServerStatus>;

  proxyStatus(): Promise<ProxyStatus>;
  proxyStart(): Promise<void>;
  proxyStop(): Promise<void>;
  proxyRestart(): Promise<void>;
  proxyKeys(): Promise<ProxyKeys>;
  regenerateClientKey(): Promise<ProxyKeys>;
  proxyLogs(): Promise<LogLine[]>;
  clearProxyLogs(): Promise<void>;
  pickProxyExecutable(): Promise<string | null>;
  /** Whether each client's own config points at this proxy with the current endpoint and key. */
  clientSetupStatus(): Promise<ClientSetupStatus[]>;
  applyClientSetup(client: ClientId): Promise<ClientSetupResult>;
  undoClientSetup(client: ClientId): Promise<ClientSetupResult>;
  /** Claude Code's machine-wide managed policy; null on platforms without one. */
  managedPolicyStatus(): Promise<ManagedPolicyStatus | null>;
  /** Writes or removes the policy after an administrator prompt; returns the status after. */
  applyManagedPolicy(): Promise<ManagedPolicyStatus | null>;
  undoManagedPolicy(): Promise<ManagedPolicyStatus | null>;
  /** Outside tools locked out of the management API by wrong keys. */
  managementLockouts(): Promise<ManagementLockout[]>;
  /** Lifts every lockout; returns the list after. */
  resetManagementLockouts(): Promise<ManagementLockout[]>;

  /** Linked Spillway instances and which one this window shows; always answered by this app. */
  remoteInstances(): Promise<RemoteInstancesState>;
  /** A new link is then linked with the others here, as linkInstance does. */
  saveRemoteInstance(draft: RemoteInstanceDraft): Promise<RemoteSaveResult>;
  removeRemoteInstance(id: string): Promise<RemoteInstancesState>;
  testRemoteInstance(draft: RemoteInstanceDraft): Promise<RemoteTestResult>;
  /** Shows another instance (null: this app's own) and reloads the window against it. */
  selectRemoteInstance(id: string | null): Promise<void>;

  /** Links the Spillway a sign-in link came from, then links it and the others here to each other. */
  linkInstance(link: string): Promise<RemoteLinkResult>;
  /** Links the linked Spillways to each other: all of them, or only `id` with the rest. Returns what failed. */
  introduceInstances(id: string | null): Promise<string[]>;
  /** Has a found Spillway (NearbySpillway.id) show a code to type here. */
  askNearby(id: string): Promise<void>;
  /** Links the Spillway asked last, once `code` is the one it shows, as linkInstance does. */
  linkNearby(code: string): Promise<RemoteLinkResult>;
  /** Takes the code off the other computer's screen again. */
  cancelNearby(): Promise<void>;
  /** Refuses the computer asking to link to this one (RemoteInstancesState.pairing). */
  dismissPairing(): Promise<void>;
  /** Asks the local network for other Spillways right away. */
  searchNearby(): Promise<void>;
  /** Whether Windows Firewall lets other computers reach this one; null when there is nothing to check. */
  webFirewall(): Promise<MobileLanFirewall | null>;
  /** Adds the rules, after Windows asks for administrator approval, and returns the new verdict. */
  allowWebFirewall(): Promise<MobileLanFirewall | null>;
  /** What an introducing Spillway calls on this one. Introduces nobody further. */
  acceptInvite(invite: WebInvite): Promise<void>;

  /** How to reach the shown instance's web server; null when it doesn't run one. */
  webAccess(): Promise<WebAccess | null>;
  /** A one-time invite to link or sign in to the shown instance; null when it doesn't serve its web API. `forLink`: its code can't sign in a browser. */
  webInvite(forLink?: boolean): Promise<WebInvite | null>;
  /** Replaces the access token and signs browsers out. Linked Spillways stay linked. */
  rotateWebToken(): Promise<WebAccess>;
  removeWebLink(id: string): Promise<WebAccess>;

  updateStatus(): Promise<UpdateStatus>;
  checkForUpdates(): Promise<void>;
  downloadUpdate(): Promise<void>;
  /** Windows: stops the proxy, runs the verified installer and quits. macOS: opens the downloaded disk image. */
  installUpdate(): Promise<void>;

  usageLatest(): Promise<{ snapshot: UsageSnapshot | null; error: string | null }>;
  usageRefresh(credentialId?: string): Promise<UsageSnapshot | null>;
  /** Spends the selected Claude grant, or a Codex reset credit. */
  useResetCredit(credentialId: string, grantId?: string): Promise<ResetCreditOutcome>;
  /** The latest automatic 5-hour window start and failure. */
  windowStartStatus(): Promise<WindowStartStatus>;
  usageHistory(): Promise<HistorySample[]>;
  usageWindowSummaries(): Promise<WindowSummary[]>;
  /** When the app was reading each account's windows, so past gaps tell no use from no reading. */
  usageObservedSpans(): Promise<ObservedSpan[]>;
  clearHistory(): Promise<void>;
  activityStorageStatus(): Promise<{ directory: string; defaultDirectory: string }>;
  moveActivityStorage(useDefault?: boolean): Promise<void>;
  activityCompactionState(): Promise<ActivityCompactionState>;
  activityCompactionStatus(): Promise<ActivityCompactionStatus>;
  /** Main confirms; resolves when the user cancels, restarts Spillway on approval. */
  compactActivityStorage(): Promise<void>;
  /** One page of stored attempts, newest first. */
  activityPage(query: ActivityPageQuery): Promise<ActivityPage>;
  activityHistory(): Promise<OlderRead<OlderBuckets>>;
  /** All of one day's attempts, newest first; for orders the database can't page. */
  activityDay(day: string, failedOnly: boolean, scope: ActivityScope): Promise<StoredActivityEvent[]>;
  /** Each local day with stored requests from `accounts`, newest first. */
  activityDaySummaries(scope: ActivityScope): Promise<ActivityDaySummary[]>;
  activityTotals(): Promise<ActivityDayTotal[]>;
  activityThinking(query: ThinkingQuery): Promise<ThinkingReport | null>;
  /** Combination cards and Compare table (Overview); null for a malformed query. */
  activityCompare(query: CompareQuery): Promise<CompareReport | null>;
  /** Matched request costs across Spillway installations for Activity → Plans. */
  activityPlanMeasurements(mode?: PlanMeasurementsMode): Promise<PlanMeasurements>;
  /** Sharing-adjusted quota estimates for forecasts. */
  activityPlanWindows(): Promise<QuotaWindowSummary[]>;
  /** Prompt bloat, cost anatomy, cold cache misses, and top burn sessions (Waste); null for a malformed query. */
  activityWaste(query: WasteQuery): Promise<WasteReport | null>;
  activityHealth(scope: ActivityScope): Promise<RateLimitHealthReport>;
  /** Share of local client usage that went through the proxy. */
  activityImportState(): Promise<ActivityImportState>;
  archiveMigrationState(): Promise<ArchiveMigrationState>;
  activityCoverage(): Promise<ProxyCoverage>;
  /** Activity and fixed forecast ranges from the same totals and local-day boundary; null holds all activity. */
  activityBucketSnapshot(days: number | null, includeHeld?: boolean): Promise<ActivityBucketSnapshot>;
  /** Deletes recent, stored and total activity. */
  clearActivity(): Promise<void>;
  /** Titles the clients gave these conversations (proxy session IDs); IDs without one are left out. */
  conversationNames(sessionIds: string[]): Promise<Record<string, string>>;
  /** Moves a conversation, and its subagents, to another account of the same provider; its prompt cache starts over. */
  moveConversation(sessionId: string, authIndex: string): Promise<void>;

  oauthStart(target: OAuthTarget): Promise<OAuthStart>;
  oauthStatus(state: string): Promise<OAuthStatus>;
  oauthCancel(state: string): Promise<void>;
  /** Completes sign-in `state` with the pasted redirect URL, `code#state`, or bare code. */
  oauthSubmitCallback(state: string, input: string): Promise<void>;
  setCredentialDisabled(credentialId: string, disabled: boolean): Promise<void>;
  setCredentialNote(credentialId: string, note: string): Promise<void>;
  setCredentialPriority(credentialId: string, priority: number): Promise<void>;
  deleteCredential(credentialId: string): Promise<void>;
  /** Asks for login files and adds them as accounts; null when cancelled. */
  importCredentials(): Promise<CredentialImportResult | null>;
  /** Asks where to save the account's login file; the saved path, or null when cancelled. */
  exportCredential(credentialId: string): Promise<string | null>;
  /** Refreshes one account's login token, or every account's when omitted. */
  renewCredentials(credentialId?: string): Promise<CredentialRenewResult>;
  credentialModels(credentialId: string): Promise<CredentialModel[]>;
  plugins(): Promise<PluginList>;
  pluginStore(refresh: boolean): Promise<StorePlugin[]>;
  installPlugin(id: string): Promise<PluginList>;
  setPluginEnabled(id: string, enabled: boolean): Promise<PluginList>;
  setPluginSettings(id: string, values: Record<string, PluginSettingValue | null>): Promise<PluginSettingsResult>;
  deletePlugin(id: string): Promise<PluginList>;
  /** API-key upstreams from config.user.yaml's `api-keys` section; keys arrive masked. */
  apiProviders(): Promise<ApiProviderList>;
  setApiKeyEnabled(family: ApiKeyFamily, name: string, id: string, enabled: boolean): Promise<ApiProviderGroup[]>;
  /** Adds a group (target null) or updates one, then applies the config; returns the groups after. */
  saveApiProvider(draft: ApiProviderDraft, target: ApiProviderTarget): Promise<ApiProviderGroup[]>;
  deleteApiProvider(family: ApiKeyFamily, name: string): Promise<ApiProviderGroup[]>;
  /** Models the upstream serves, for the editor's model picker. Saved keys stay in the main process. */
  upstreamModels(request: UpstreamModelsRequest): Promise<CredentialModel[]>;

  setLimitTrays(images: { id: string; png1x: string; png2x: string; tooltip: string }[]): Promise<void>;
  setAppTooltip(text: string): Promise<void>;
  /** Whether the taskbar (Windows) or menu bar (macOS) is dark, so tray digits stay readable. */
  taskbarDark(): Promise<boolean>;

  openExternal(url: string): Promise<void>;
  /** userConfig creates config.user.yaml when missing and opens it in the default editor. */
  openPath(which: 'data' | 'config' | 'auths' | 'logs' | 'userConfig' | 'activityStorage'): Promise<void>;
  copyText(text: string): Promise<void>;

  /** Shows a sample notice through the chosen delivery. */
  noticePreview(): Promise<void>;

  windowMinimize(): void;
  windowToggleMaximize(): void;
  windowClose(): void;
  quit(): void;
  /** Signals main that the renderer entry script mounted Solid into #root. */
  rendererMounted(): void;
  /** Signals main that initial startup data loaded and the UI is ready to reveal. */
  appReady(): void;

  /** Authoritative early resets detected by main (excluding manual reset-credit spends). */
  detectedEarlyResets(): Promise<ActiveEarlyReset[]>;
  /** Recent early resets persisted across restarts and synced across linked instances. */
  earlyResetRecords(): Promise<RecordedEarlyReset[]>;
  recordEarlyResets(entries: RecordedEarlyReset[], propagate?: boolean): Promise<RecordedEarlyReset[]>;
  /** Dismissed early resets synced across this instance, linked instances, and paired phones. */
  earlyResetDismissals(): Promise<EarlyResetDismissal[]>;
  dismissEarlyResets(entries: EarlyResetDismissalInput[], propagate?: boolean): Promise<EarlyResetDismissal[]>;

  onSnapshot(cb: (s: UsageSnapshot) => void): () => void;
  onUsageError(cb: (message: string) => void): () => void;
  onProxyStatus(cb: (s: ProxyStatus) => void): () => void;
  onProxyLog(cb: (l: LogLine) => void): () => void;
  onMaximized(cb: (maximized: boolean) => void): () => void;
  /** Main asks to show a Settings section (an id from the renderer's SettingsSection). */
  onOpenSettings(cb: (section: string) => void): () => void;
  onOpenProxy(cb: () => void): () => void;
  onClientSetupChanged(cb: () => void): () => void;
  /** The shown instance's access token, or the Spillways linked to it, changed. */
  onWebAccessChanged(cb: () => void): () => void;
  onSettings(cb: (s: AppSettings) => void): () => void;
  onActivityImport(cb: (state: ActivityImportState) => void): () => void;
  onArchiveMigration(cb: (state: ArchiveMigrationState) => void): () => void;
  onActivityCompaction(cb: (state: ActivityCompactionState) => void): () => void;
  onActivityReset(cb: () => void): () => void;
  /** The event stream reopened after a drop, so events may have been missed. */
  onResync(cb: () => void): () => void;
  onPriceCatalog(cb: (state: PriceCatalogState) => void): () => void;
  onActivity(cb: (e: StoredActivityEvent) => void): () => void;
  onActivityBuckets(cb: (delta: ActivityBucketDelta) => void): () => void;
  onUpdateStatus(cb: (s: UpdateStatus) => void): () => void;
  onTaskbarDark(cb: (dark: boolean) => void): () => void;
  onRemoteInstances(cb: (state: RemoteInstancesState) => void): () => void;
  onEarlyResetDismissals(cb: (dismissals: EarlyResetDismissal[]) => void): () => void;
}

export { INVOKE, SEND, EVENTS, PAGE_GENERATION, PAGE_HEADER, PAGE_PARAMETER, PAGE_RELOAD } from './ipcChannels';
