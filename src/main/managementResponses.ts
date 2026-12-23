import type { CredentialModel, CredentialRenewResult, ManagementLockout, OAuthStart } from '@shared/types';

export const optStr = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** Reads `{ models: [{ id, display_name?, owned_by? }] }`; rows without an id are dropped. */
export function parseCredentialModels(data: unknown): CredentialModel[] {
  const rows = (data as { models?: unknown } | null)?.models;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((r: Record<string, unknown>) =>
    typeof r?.id === 'string' && r.id ? [{ id: r.id, displayName: optStr(r.display_name), ownedBy: optStr(r.owned_by), ...(typeof r.created === 'number' && Number.isFinite(r.created) && r.created > 0 ? { created: r.created } : {}) }] : [],
  );
}

/** Reads `{ results: [{ id, success, error? }] }` from a refresh of every account. */
export function parseRenewAll(data: unknown): CredentialRenewResult {
  const rows = (data as { results?: unknown } | null)?.results;
  const list = Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
  const failed = list.filter((r) => r?.success !== true).map((r) => ({ name: String(r?.id ?? '?'), error: optStr(r?.error) ?? 'Refresh failed' }));
  return { renewed: list.length - failed.length, failed };
}

/** Reads `{ lockouts: [{ ip, failures, failures_allowed, locked_until }] }`; malformed rows are dropped. */
export function parseLockouts(data: unknown): ManagementLockout[] {
  const rows = (data as { lockouts?: unknown } | null)?.lockouts;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((r: Record<string, unknown>) =>
    typeof r?.ip === 'string' && typeof r.failures === 'number' && typeof r.failures_allowed === 'number'
      ? [{ ip: r.ip, failures: r.failures, failuresAllowed: r.failures_allowed, lockedUntil: typeof r.locked_until === 'string' ? r.locked_until : null }]
      : [],
  );
}

/**
 * Reads `GET /oauth/auth-url`. `flow` names what the proxy started; a proxy without `mode` support omits it,
 * so the sign-in falls back to `redirect`. Returns null without a URL and state.
 */
export function parseOAuthStart(data: unknown): OAuthStart | null {
  const d = data as Record<string, unknown> | null;
  const state = optStr(d?.state);
  if (!state) return null;
  if (d?.flow === 'complete' || d?.completed === true) {
    return { state, url: '', flow: 'complete' };
  }
  const url = optStr(d?.url);
  if (!url) return null;
  // The proxy polls every device flow (Codex, xAI, Kimi, Meta, Copilot); some prefill the code in `url` and send none.
  if (d?.flow === 'device') {
    const expiresIn = d.expires_in;
    return { url, state, flow: 'device', userCode: optStr(d.user_code), expiresInSec: typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn : null };
  }
  return { url, state, flow: d?.flow === 'code' ? 'code' : 'redirect' };
}
