/** IPC contract shared by main, preload and renderer. */
import type { UpdateStatus as ToolkitUpdateStatus } from '@cujuju/electron-updates';
import type { BuildInfo } from './buildInfo';

export type ProviderId = string;

/** Exact window reset transition recorded by the proxy before any poll debounce. */
export interface WindowLastReset {
  detectedAt: string;
  previousResetAt: string | null;
  newResetAt: string | null;
  previousUsedPercent: number | null;
  newUsedPercent: number | null;
}

export interface LimitWindow {
  /** Stable key from the proxy, e.g. five_hour, seven_day, monthly. */
  key: string;
  label: string;
  /** 0–100; null when the proxy has not observed it yet. */
  usedPercent: number | null;
  resetsAt: string | null;
  status: 'allowed' | 'allowed_warning' | 'rejected' | null;
  /** Window length; null when the provider does not say. */
  durationMs: number | null;
  /** Model-, feature- or spend-specific window; only unscoped windows describe the account and drive routing. */
  scoped: boolean;
  /** After a reset: 'fixed' starts the next period at once, 'on_use' with the next request; null when unknown. */
  resetCadence: 'fixed' | 'on_use' | null;
  /** Time this specific window reading was observed from the provider, when reported separately. */
  observedAt?: string | null;
  /** Most recent reset transition observed directly by the proxy, when supported. */
  lastReset?: WindowLastReset | null;
}

export interface CredentialPlan {
  /** Provider tier, e.g. default_claude_max_5x. */
  tier: string;
  /** Short name, e.g. "Max 5x" or "Pro". */
  label: string;
  /** 5-hour session usage relative to Pro (Max 5x = 5); null when unknown. */
  multiplier: number | null;
}

/** One provider grant; scope describes what a reset restores, independently of its campaign label. */
export interface ResetCreditGrant {
  id: string;
  label: string;
  /** 'general' or a model name, e.g. 'fable'; 'unknown' comes only from older proxies. */
  scope: string;
  available: number;
  applicable: number;
  expiresAt: string | null;
  clears: string[];
  givesBackWeekly: boolean | null;
  unavailableReason: string | null;
}

/** An account's rate-limit reset credits as of the proxy's last lookup. */
export interface ResetCredits {
  /** Credits the account holds. */
  available: number;
  /** Credits usable now, i.e. against a limit the account has reached. */
  applicable: number;
  checkedAt: string;
  /** When held credits expire (ISO), soonest first. May be shorter than `available`: some credits never expire, or the list lookup failed. */
  expiries: string[];
  /** Claude grants; absent for Codex and older proxies. */
  grants?: ResetCreditGrant[];
  /** Set by the app: a reset was applied after this lookup, so spending is refused until a later one. */
  awaitingRefresh?: boolean;
}

/** The provider's answer to spending a reset credit: spent, nothing to clear, none usable, or a replayed request. */
export const RESET_CREDIT_OUTCOMES = ['reset', 'nothing_to_reset', 'no_credit', 'already_redeemed'] as const;
export type ResetCreditOutcome = (typeof RESET_CREDIT_OUTCOMES)[number];

/** The latest automatic 5-hour window start and failure, for Settings. */
export interface WindowStartStatus {
  lastStart: { credentialId: string; model: string; at: string } | null;
  lastError: { credentialId: string; message: string; at: string } | null;
}

export interface Credential {
  id: string;
  /** Auth file name; the management API addresses credentials by it. */
  name: string;
  authIndex: string;
  /** Cross-machine stable privacy-safe key (SHA-256 of provider+email, or credential ID hash). */
  accountKey?: string;
  provider: ProviderId;
  /** User note if set, else the proxy's label, else the email. */
  label: string;
  note: string | null;
  email: string | null;
  /** Config-backed upstream key; request counts are since the proxy started. Raw keys never cross IPC. */
  apiKey?: { masked: string; success: number; failed: number } | null;
  /** Present when the credential is backed by a local CLI (quota-only, no OAuth tokens). */
  authMode?: 'cli';
  lastUsedAt: string | null;
  disabled: boolean;
  /** True when POST /usage/refresh supports this credential. */
  canRefresh: boolean;
  status: string;
  statusMessage: string | null;
  priority: number;
  cooldownUntil: string | null;
  observedAt: string | null;
  rateLimitHeaders?: Record<string, string>;
  rateLimitHeadersObservedAt?: string;
  /** The account the proxy would pick for a new conversation on this provider. */
  nextPick: boolean;
  /** The "use this account" override; it takes traffic ahead of the routing strategy while available. */
  preferred: boolean;
  /** Weighted-round-robin weight; 0 excludes the account from that strategy. */
  weight: number;
  /** Subscription plan from the provider's profile; null when unknown. */
  plan: CredentialPlan | null;
  /** Null when never reported. */
  resetCredits: ResetCredits | null;
  windows: LimitWindow[];
}

export interface UsageSnapshot {
  fetchedAt: string;
  strategy: string;
  credentials: Credential[];
}

export type ProxyState = 'stopped' | 'starting' | 'running' | 'stopping' | 'crashed' | 'missing-binary' | 'port-busy';

export interface ProxyStatus {
  state: ProxyState;
  pid: number | null;
  port: number;
  startedAt: string | null;
  lastError: string | null;
  executablePath: string | null;
  endpoint: string;
  /** Why config.user.yaml was ignored; null when it applied or does not exist. */
  userConfigError: string | null;
  /** The running proxy's version and build, from its management headers; null until it answers. */
  build: BuildInfo | null;
}

/** One stored point of the usage history used for drain rate and the chart. */
export interface HistorySample {
  at: string;
  /** Per-source login links for matching exported requests across machines. A null key identifies excluded API traffic. */
  accounts?: Record<string, { authIndex: string; key: string | null; provider: string }>;
  /** credential id → window key → used percent. */
  used: Record<string, Record<string, number>>;
  /** credential id → window key → reset time (epoch ms), when known. Absent in samples saved before resets were stored. */
  resets?: Record<string, Record<string, number>>;
  /** credential id → window key → provider observation time (epoch ms), when known per window. */
  observed?: Record<string, Record<string, number>>;
  /** credential id → plan tier/multiplier signature, when known. */
  plans?: Record<string, string>;
  /** Per-window plan overrides retained when stale observations carry forward an earlier window reading. */
  windowPlans?: Record<string, Record<string, string>>;
}

/** A stretch in which the app read one account's window with no missed reading (epoch ms). */
export interface ObservedSpan {
  credentialId: string;
  key: string;
  from: number;
  to: number;
}

/** One limit window of one account (current or finished), folded from readings as they arrive (src/main/windowSummaries.ts). */
export interface WindowSummary {
  credentialId: string;
  key: string;
  /** First and last history sample inside the window (epoch ms). */
  firstSampleAt: number;
  lastSampleAt: number;
  /** First reset reading for the window (epoch ms). */
  resetAt: number;
  /** Set when a new window began before `resetAt` (e.g. a reset credit); the window ended then. */
  endedAt: number | null;
  /** Highest used percent seen, as reported (may exceed 100). */
  peak: number;
  /** First sample at or above 100%, or null. */
  exhaustedAt: number | null;
}

export interface OAuthProvider {
  id: string;
  label: string;
}

/** Sign-in flow: `redirect` (localhost/pasted), `device` (proxy polls), `code` (pasted code), `complete` (already signed in via CLI). */
export type OAuthFlow = 'redirect' | 'device' | 'code' | 'complete';

/** Sign-in mode per provider for a browser that can't reach the proxy's localhost; others keep `redirect`. */
const REMOTE_OAUTH_FLOWS: Readonly<Record<string, Exclude<OAuthFlow, 'redirect' | 'complete'>>> = { codex: 'device', claude: 'code' };
export const remoteOAuthFlow = (provider: string): Exclude<OAuthFlow, 'redirect' | 'complete'> | undefined =>
  Object.hasOwn(REMOTE_OAUTH_FLOWS, provider) ? REMOTE_OAUTH_FLOWS[provider] : undefined;

export type OAuthStart =
  | { state: string; url: string; flow: 'redirect' | 'code' }
  | { state: string; url: string; flow: 'device'; userCode: string | null; expiresInSec: number | null }
  | { state: string; url: ''; flow: 'complete' };

/** A new `provider` account, or a fresh sign-in for credential `credentialId`. `remote`: the browser can't reach the proxy's localhost. */
export type OAuthTarget = { provider: string; credentialId?: string; remote?: boolean };

export type OAuthStatus =
  | { status: 'wait' }
  | { status: 'ok' }
  | { status: 'error'; error: string };

/** A model an account serves, from the proxy's model registry. */
export interface CredentialModel {
  created?: number | null;
  id: string;
  displayName: string | null;
  ownedBy: string | null;
}

/** Login files picked for import; `replaced` names overwrote an account that already existed. */
export interface CredentialImportResult {
  imported: string[];
  replaced: string[];
  failed: { name: string; error: string }[];
}

/** Login renewal; `failed` lists accounts whose token refresh errored. */
export interface CredentialRenewResult {
  renewed: number;
  failed: { name: string; error: string }[];
}

export interface ProxyKeys {
  clientApiKey: string;
  /** Null when the dev build uses production's management key, which it holds only hashed. */
  managementKey: string | null;
  endpoint: string;
  /** Production's app name when this dev build uses its keys and accounts. */
  sharedFrom: string | null;
}

export interface LogLine {
  at: string;
  stream: 'stdout' | 'stderr' | 'app';
  text: string;
}

/** Coding clients whose own config the Proxy page can point at the proxy. */
export type ClientId = 'claude' | 'codex';
/** out-of-date: applied, but the endpoint or key has changed since (port change, regenerated key). */
export type ClientSetupState = 'not-applied' | 'applied' | 'out-of-date';

/** Claude Code's machine-wide managed policy, which apps that skip user settings still read. */
export interface ManagedPolicyStatus {
  monitored: boolean;
  state: ClientSetupState;
  /** The policy file Spillway owns. */
  path: string;
  /** Why the file could not be read; null when it could. */
  error: string | null;
}

export interface ClientSetupStatus {
  monitored: boolean;
  client: ClientId;
  state: ClientSetupState;
  /** Config file, with the home folder shown as ~. */
  path: string;
  /** Why the file could not be read; null when it could. */
  error: string | null;
}

/** A client IP with failed management keys (an outside tool such as T3 Code's usage hub; the app itself is exempt). */
export interface ManagementLockout {
  ip: string;
  failures: number;
  /** Total failures that earn the next lockout. */
  failuresAllowed: number;
  /** ISO time; null when not locked out. */
  lockedUntil: string | null;
}

/** An app running the client: it keeps the settings it started with. */
export interface ClientProcess {
  pid: number;
  app: string;
}

export interface ClientSetupResult {
  statuses: ClientSetupStatus[];
  /** Codex only: apps running a Codex, which keeps its old settings until restarted. Null when the process list could not be read. */
  restart: ClientProcess[] | null;
}

/** Update progress, shown under Settings → Updates. `installing`: it restarts into the update by itself; `from` is the version still running. */
export type UpdateStatus = ToolkitUpdateStatus | { state: 'installing'; from: string; version: string; nightly: boolean };

export * from './activityTypes';
