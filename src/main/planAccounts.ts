import { createHash } from 'node:crypto';
import type { Credential, HistorySample } from '@shared/types';

/** OAuth auth indexes include a machine-local path. Match only unique provider logins, without exporting their email. */
export type PlanAccounts = NonNullable<HistorySample['accounts']>;

/** Sentinel `accountKey` stamped on API-key requests so remote Plans reads exclude them without warning. */
export const API_KEY_ACCOUNT = 'api-key';

/** Primary key for `account_links` rows: uniquely identifies one local `(provider, authIndex)` slot. */
export const accountLinkKey = (provider: string, authIndex: string): string => JSON.stringify([provider, authIndex]);

/** SHA-256 digest of a credential ID so `account-link` exports never expose raw emails inside auth file names. */
export const credentialIdHash = (id: string): string => createHash('sha256').update(id).digest('hex');

type PlanCredentialInput = Pick<Credential, 'id' | 'provider' | 'authIndex' | 'email' | 'apiKey'> & { disabled?: boolean };

function classifyLogins(credentials: readonly PlanCredentialInput[]) {
  const excluded: PlanAccounts = {};
  const entries = credentials.flatMap(({ id, provider, authIndex, email, apiKey, disabled }) => {
    const login = email?.trim().toLowerCase();
    if (!authIndex) return [];
    if (apiKey) {
      excluded[`api:${authIndex}`] = { authIndex, provider, key: null };
      return [];
    }
    if (!login) return [];
    const key = createHash('sha256').update(JSON.stringify([provider, login])).digest('hex');
    return [[id, { authIndex, key, provider, disabled: disabled === true }] as const];
  });
  const totalCounts = new Map<string, number>();
  const activeCounts = new Map<string, number>();
  for (const [, { key, disabled }] of entries) {
    totalCounts.set(key, (totalCounts.get(key) ?? 0) + 1);
    if (!disabled) activeCounts.set(key, (activeCounts.get(key) ?? 0) + 1);
  }
  return { excluded, entries, totalCounts, activeCounts };
}

export function planAccounts(credentials: readonly PlanCredentialInput[]): PlanAccounts {
  const { excluded, entries, totalCounts, activeCounts } = classifyLogins(credentials);
  // Disabled duplicates must not cancel a unique active login for the same (provider, email).
  const kept = entries
    .filter(([, { key, disabled }]) => totalCounts.get(key) === 1 || (!disabled && activeCounts.get(key) === 1))
    .map(([id, { authIndex, key, provider }]) => [id, { authIndex, key, provider }] as const);
  return { ...excluded, ...Object.fromEntries(kept) };
}

/** Maps each ambiguous `(provider, email)` digest to the local credential IDs that share it. */
export function ambiguousPlanAccountKeys(credentials: readonly PlanCredentialInput[]): Record<string, string[]> {
  const { entries, totalCounts, activeCounts } = classifyLogins(credentials);
  const out: Record<string, string[]> = {};
  for (const [id, { key, disabled }] of entries) {
    const total = totalCounts.get(key) ?? 0;
    const active = activeCounts.get(key) ?? 0;
    if ((active > 1 && !disabled) || (active === 0 && total > 1)) (out[key] ??= []).push(id);
  }
  return out;
}

/** Maps `provider:email` → `authIndex` from the same unique-active-login selection as `planAccounts`. */
export function emailAccountMap(
  credentials: readonly PlanCredentialInput[],
  links: PlanAccounts = planAccounts(credentials),
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const c of credentials) {
    if (c.email && c.authIndex && links[c.id]?.key) map[`${c.provider}:${c.email.trim().toLowerCase()}`] = c.authIndex;
  }
  return map;
}
