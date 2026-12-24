import { parseBuildInfo, type BuildInfo } from '@shared/buildInfo';
import { RESET_CREDIT_OUTCOMES, type CredentialModel, type OAuthFlow, type CredentialRenewResult, type ManagementLockout, type OAuthStart, type OAuthStatus, type ResetCreditOutcome, type UsageSnapshot } from '@shared/types';
import { optStr, parseCredentialModels, parseLockouts, parseOAuthStart, parseRenewAll } from './managementResponses';
import { oauthCallbackBody, type OAuthCallbackInput } from './oauthCallbackInput';
import { parseUsageSnapshot } from './usageParse';

export { parseCredentialModels, parseLockouts, parseRenewAll } from './managementResponses';

/** Management calls are loopback; anything slower means the proxy is wedged. */
const REQUEST_TIMEOUT_MS = 10_000;
/** Usage refresh calls Anthropic once per account, so it gets more room. */
const REFRESH_TIMEOUT_MS = 60_000;
/** OAuth start can run `agy login --status` (10s) and `agy login --no-browser` (15s). */
const OAUTH_START_TIMEOUT_MS = 30_000;
const PING_TIMEOUT_MS = 1_500;
/** The proxy bounds a window start at one minute (docs/desktop-api.md); this leaves room for its reply. */
const WINDOW_START_TIMEOUT_MS = 70_000;
/** Plugin installation downloads a release asset from GitHub. */
const PLUGIN_INSTALL_TIMEOUT_MS = 120_000;

interface PluginEntry {
  id: string;
  enabled: boolean;
  effective_enabled: boolean;
  registered: boolean;
  oauth_provider_entries?: { identifier: string; name: string }[];
  oauth_providers?: string[];
  metadata?: { name?: string; version?: string };
  config_fields?: { name: string; type: string; default?: unknown; enum_values?: string[] | null; description?: string }[];
  config_error?: string;
}

interface PluginStoreEntry {
  id: string;
  name: string;
  description: string;
  author: string;
  version: string;
  repository: string;
  tags?: string[];
  installed: boolean;
  update_available: boolean;
}

export class ManagementError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null = null) {
    super(message);
  }
}

const RATE_LIMITED_REFRESH_PREFIX = 'Usage lookup rate-limited';
const RATE_LIMIT_RE = /\b429\b|rate[- ]?limit/i;

function formatRefreshFailures(snapshot: UsageSnapshot, entries: [string, string][]): string {
  const matched = entries.map(([id]) => snapshot.credentials.find((c) => c.id === id) ?? null);
  const labels = matched.map((c) => c?.label.trim() ?? '');
  const subject = labels.every(Boolean)
    ? labels.join(', ')
    : `${entries.length} ${entries.length === 1 ? 'account' : 'accounts'}`;
  if (entries.every(([, err]) => RATE_LIMIT_RE.test(err))) {
    const hasCached = matched.every((c) => c !== null && c.windows.some((w) => w.usedPercent !== null));
    return hasCached
      ? `${RATE_LIMITED_REFRESH_PREFIX} for ${subject}. Showing cached quota; try again in a few minutes.`
      : `${RATE_LIMITED_REFRESH_PREFIX} for ${subject}. Try again in a few minutes.`;
  }
  const reasons = [...new Set(entries.map(([, err]) => (RATE_LIMIT_RE.test(err) ? 'rate-limited by provider' : err)))];
  return `Could not refresh ${subject}: ${reasons.join('; ')}`;
}

/** A refresh can update some accounts while others fail. Keep both results. */
export class UsageRefreshError extends Error {
  /** `outcome` is set when a reset-credit spend got its answer before the refresh failed. */
  constructor(readonly snapshot: UsageSnapshot, failures: string[], message?: string, readonly outcome?: ResetCreditOutcome) {
    super(message ?? `Could not refresh ${failures.length} ${failures.length === 1 ? 'account' : 'accounts'}: ${[...new Set(failures)].join('; ')}`);
  }
}

class ManagementClient {
  async captureLease(enabled: boolean): Promise<void> {
    const reply = await this.request('PUT', '/observability/captures/lease', { enabled, version: 2 }) as { version?: number };
    if (enabled && reply?.version !== 2) throw new Error('Proxy does not support complete body capture; update the proxy binary');
  }
  async captures(after: number): Promise<import('@shared/archive').CapturePage> {
    return await this.request('GET', `/observability/captures?after=${after}`) as import('@shared/archive').CapturePage;
  }
  async acknowledgeCaptures(epoch: string, sequence: number): Promise<void> { await this.request('POST', '/observability/captures/ack', { epoch, sequence }); }
  async clearCaptures(): Promise<void> { await this.request('DELETE', '/observability/captures'); }
  private base = '';
  private key = '';

  configure(endpoint: string, key: string): void {
    this.base = `${endpoint}/v8/management`;
    this.key = key;
  }

  private async request(method: string, path: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    return (await this.send(method, path, body === undefined ? undefined : JSON.stringify(body), timeoutMs)).data;
  }

  /** `bodyText` is sent verbatim as JSON; `text` is the response before parsing. */
  private async send(method: string, path: string, bodyText: string | undefined, timeoutMs: number): Promise<{ data: unknown; text: string; headers: Headers }> {
    if (!this.base) throw new ManagementError('Proxy not configured', 0);
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.key}`,
        ...(bodyText === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: bodyText,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data: unknown = undefined;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const detail = typeof data === 'object' ? data as { error?: unknown; message?: unknown } | null : null;
      const message = optStr(detail?.message) ?? (detail?.error === undefined ? `HTTP ${res.status}` : String(detail.error));
      const code = typeof detail?.error === 'string' ? detail.error : null;
      throw new ManagementError(message, res.status, code);
    }
    return { data, text, headers: res.headers };
  }

  /** The proxy's version and build from its management headers; null while it does not answer. */
  async ping(): Promise<BuildInfo | null> {
    try {
      const { headers } = await this.send('GET', '/config/routing/strategy', undefined, PING_TIMEOUT_MS);
      return parseBuildInfo(headers.get('X-CPA-VERSION'), headers.get('X-CPA-COMMIT'), headers.get('X-CPA-BUILD-DATE'));
    } catch {
      return null;
    }
  }

  async usage(): Promise<UsageSnapshot> {
    return parseUsageSnapshot(await this.request('GET', '/usage/windows'));
  }

  async refreshUsage(authIndex?: string): Promise<UsageSnapshot> {
    const raw = await this.request('POST', '/usage/refresh', authIndex ? { auth_index: authIndex } : {}, REFRESH_TIMEOUT_MS);
    const snapshot = parseUsageSnapshot(raw);
    const errors = (raw as { errors?: unknown } | null)?.errors;
    const entries = errors && typeof errors === 'object' && !Array.isArray(errors)
      ? Object.entries(errors).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0)
      : [];
    if (entries.length) throw new UsageRefreshError(snapshot, entries.map(([, err]) => err), formatRefreshFailures(snapshot, entries));
    return snapshot;
  }

  /** Spends one reset credit; the proxy answers with the provider's outcome and fresh usage. */
  async useResetCredit(authIndex: string, grantId?: string): Promise<{ outcome: ResetCreditOutcome; snapshot: UsageSnapshot }> {
    const res = (await this.request('POST', '/usage/reset-credit', { auth_index: authIndex, ...(grantId === undefined ? {} : { grant_id: grantId }) }, REFRESH_TIMEOUT_MS)) as { code?: unknown; usage?: unknown; refresh_error?: unknown };
    const outcome = RESET_CREDIT_OUTCOMES.find((o) => o === res.code);
    if (!outcome) throw new Error(`Unexpected reset outcome: ${String(res.code)}`);
    const snapshot = parseUsageSnapshot(res.usage);
    if (typeof res.refresh_error === 'string' && res.refresh_error) {
      throw new UsageRefreshError(snapshot, [res.refresh_error], outcome === 'reset'
        ? 'Reset applied, but usage refresh failed. Refresh usage before spending another.'
        : 'Usage refresh failed. Refresh usage before trying another reset.', outcome);
    }
    return { outcome, snapshot };
  }

  /** Sends one minimal request through the account so its 5-hour window starts now; answers with fresh usage. */
  async startWindow(authIndex: string, model: string): Promise<UsageSnapshot> {
    const res = (await this.request('POST', '/usage/start-window', { auth_index: authIndex, model }, WINDOW_START_TIMEOUT_MS)) as { usage?: unknown };
    return parseUsageSnapshot(res.usage);
  }

  async shutdown(): Promise<boolean> {
    try {
      await this.request('POST', '/server/shutdown', {});
      return true;
    } catch {
      return false;
    }
  }

  async shutdownAt(endpoint: string, key: string): Promise<boolean> {
    try {
      const res = await fetch(`${endpoint}/v8/management/server/shutdown`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Initiates a bounded supervisor handoff lease on the currently supervised proxy. */
  async handoff(graceMs?: number): Promise<{ handoffToken: string; graceMs: number; expiresAt: string }> {
    const body = graceMs === undefined ? {} : { grace_ms: graceMs };
    const data = (await this.request('POST', '/server/handoff', body)) as { handoff_token?: unknown; grace_ms?: unknown; expires_at?: unknown };
    if (typeof data?.handoff_token !== 'string' || typeof data.grace_ms !== 'number' || typeof data.expires_at !== 'string') {
      throw new ManagementError('Proxy returned an invalid handoff response', 0);
    }
    return { handoffToken: data.handoff_token, graceMs: data.grace_ms, expiresAt: data.expires_at };
  }

  /** Claims a handed-off proxy using its single-use token, rotating the supervisor password and parent PID. */
  async claim(
    endpoint: string,
    params: { handoffToken: string; supervisorPassword: string; parentPid: number },
  ): Promise<{ build: BuildInfo | null; parentPid: number }> {
    const res = await fetch(`${endpoint}/v8/management/server/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        handoff_token: params.handoffToken,
        supervisor_password: params.supervisorPassword,
        parent_pid: params.parentPid,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    let data: unknown = undefined;
    try { data = text ? JSON.parse(text) : undefined; } catch { data = text; }
    if (!res.ok) {
      const detail = typeof data === 'object' ? data as { error?: unknown; message?: unknown } | null : null;
      const message = optStr(detail?.message) ?? (detail?.error === undefined ? `HTTP ${res.status}` : String(detail.error));
      const code = typeof detail?.error === 'string' ? detail.error : null;
      throw new ManagementError(message, res.status, code);
    }
    const build = parseBuildInfo(res.headers.get('X-CPA-VERSION'), res.headers.get('X-CPA-COMMIT'), res.headers.get('X-CPA-BUILD-DATE'));
    return { build, parentPid: params.parentPid };
  }

  async startOAuth(target: OAuthAuthTarget, mode?: Exclude<OAuthFlow, 'redirect' | 'complete'>): Promise<OAuthStart> {
    const start = parseOAuthStart(await this.request('GET', `/oauth/auth-url?${oauthStartQuery(target, mode)}`, undefined, OAUTH_START_TIMEOUT_MS));
    if (!start) throw new ManagementError('Proxy returned no sign-in URL', 0);
    return start;
  }

  async oauthStatus(state: string): Promise<OAuthStatus> {
    const data = (await this.request('GET', `/oauth/status?${new URLSearchParams({ state })}`)) as { status?: unknown; error?: unknown };
    if (data?.status === 'ok') return { status: 'ok' };
    if (data?.status === 'wait') return { status: 'wait' };
    return { status: 'error', error: typeof data?.error === 'string' ? data.error : 'Sign-in failed' };
  }

  async cancelOAuth(state: string): Promise<void> {
    await this.request('DELETE', `/oauth/session?${new URLSearchParams({ state })}`);
  }

  /** Completes a pending sign-in with a callback the browser could not deliver to the proxy, e.g. from another machine. */
  async submitOAuthCallback(input: OAuthCallbackInput): Promise<void> {
    await this.request('POST', '/oauth/callback', oauthCallbackBody(input));
  }

  async setDisabled(name: string, disabled: boolean): Promise<void> {
    await this.request('PATCH', '/credentials/status', { name, disabled });
  }

  async setFields(name: string, fields: { note?: string; priority?: number }): Promise<void> {
    await this.request('PATCH', '/credentials/fields', { name, ...fields });
  }

  async deleteCredential(name: string): Promise<void> {
    await this.request('DELETE', `/credentials?${new URLSearchParams({ name })}`);
  }

  /** Saves a login file under `name`, replacing one with the same name. The proxy validates the JSON. */
  async uploadCredential(name: string, json: string): Promise<void> {
    await this.send('POST', `/credentials?${new URLSearchParams({ name })}`, json, REQUEST_TIMEOUT_MS);
  }

  /** The login file's exact bytes as the proxy stores them. */
  async downloadCredential(name: string): Promise<string> {
    return (await this.send('GET', `/credentials/download?${new URLSearchParams({ name })}`, undefined, REQUEST_TIMEOUT_MS)).text;
  }

  async credentialModels(name: string): Promise<CredentialModel[]> {
    return parseCredentialModels(await this.request('GET', `/credentials/models?${new URLSearchParams({ name })}`));
  }

  /** Forces a token refresh for one account, or every account when `name` is omitted. */
  async renewCredentials(name?: string): Promise<CredentialRenewResult> {
    if (name) {
      try {
        await this.request('POST', '/credentials/refresh', { name }, REFRESH_TIMEOUT_MS);
        return { renewed: 1, failed: [] };
      } catch (err) {
        return { renewed: 0, failed: [{ name, error: err instanceof Error ? err.message : String(err) }] };
      }
    }
    return parseRenewAll(await this.request('POST', '/credentials/refresh', { all: true }, REFRESH_TIMEOUT_MS));
  }

  /** Opens the live request stream (server-sent events); the caller reads and closes the body. */
  async events(signal: AbortSignal, lastEventId?: string | null): Promise<ReadableStream<Uint8Array>> {
    if (!this.base) throw new ManagementError('Proxy not configured', 0);
    const headers: Record<string, string> = { Authorization: `Bearer ${this.key}`, Accept: 'text/event-stream' };
    if (lastEventId) headers['Last-Event-ID'] = lastEventId;
    const res = await fetch(`${this.base}/usage/events`, { headers, signal });
    if (!res.ok || !res.body) throw new ManagementError(`HTTP ${res.status}`, res.status);
    return res.body;
  }

  async lockouts(): Promise<ManagementLockout[]> {
    return parseLockouts(await this.request('GET', '/server/lockouts'));
  }

  async resetLockouts(): Promise<void> {
    await this.request('DELETE', '/server/lockouts');
  }

  async plugins(timeoutMs = REQUEST_TIMEOUT_MS): Promise<{ entries: PluginEntry[]; cgo: boolean; configGeneration: number | null }> {
    const { data, headers } = await this.send('GET', '/plugins', undefined, timeoutMs);
    const { plugins, config_generation } = data as { plugins: PluginEntry[]; config_generation?: number };
    return { entries: plugins, cgo: headers.get('X-CPA-SUPPORT-PLUGIN') === '1', configGeneration: config_generation ?? null };
  }

  async pluginStore(refresh: boolean): Promise<PluginStoreEntry[]> {
    const data = await this.request('GET', refresh ? '/plugins/store?refresh=true' : '/plugins/store');
    return (data as { plugins: PluginStoreEntry[] }).plugins;
  }

  async installPlugin(id: string): Promise<void> {
    await this.request('POST', `/plugins/store/${encodeURIComponent(id)}/install`, undefined, PLUGIN_INSTALL_TIMEOUT_MS);
  }

  async pluginConfig(id: string): Promise<Record<string, unknown>> {
    return await this.request('GET', `/config/plugins/configs/${encodeURIComponent(id)}`) as Record<string, unknown>;
  }

  async deletePlugin(id: string): Promise<void> {
    await this.request('DELETE', `/plugins/${encodeURIComponent(id)}`);
  }

  /** Tray "Use account" override; an empty authIndex restores automatic routing. */
  async setPreferredAccount(provider: string, authIndex: string): Promise<void> {
    await this.request('PUT', '/routing/preferred-auth', { provider, auth_index: authIndex });
  }

  /** Rebinds a conversation (a request's session ID), and its subagents, to another account of the same provider. */
  async moveConversation(sessionId: string, authIndex: string): Promise<void> {
    try {
      await this.request('POST', '/routing/move-session', { session_id: sessionId, auth_index: authIndex });
    } catch (e) {
      if (e instanceof ManagementError) {
        const text = MOVE_FAILURE_TEXT[e.status];
        if (text) throw new ManagementError(text, e.status, e.code);
      }
      throw e;
    }
  }
}

/** Move-session failures the user can act on, by HTTP status. */
const MOVE_FAILURE_TEXT: Record<number, string> = {
  404: 'The conversation is no longer bound to an account, or that account is gone. Its next request picks an account.',
  409: 'Session affinity is off, so conversations are not bound to accounts.',
};

export const management = new ManagementClient();

/** A new account for a provider, or a re-sign-in bound to one auth file. */
export type OAuthAuthTarget = { provider: string } | { name: string };

/** `GET /oauth/auth-url` query. `name` binds the session to that auth file, refusing other accounts. `mode` asks for a flow without a localhost redirect. */
export function oauthStartQuery(target: OAuthAuthTarget, mode?: Exclude<OAuthFlow, 'redirect'>): URLSearchParams {
  return new URLSearchParams({ ...('name' in target ? { name: target.name } : { provider: target.provider }), is_webui: 'true', ...(mode ? { mode } : {}) });
}
