import { createHash } from 'node:crypto';
import type { Credential, HistorySample } from '@shared/types';

/** OAuth auth indexes include a machine-local path. Match only unique provider logins, without exporting their email. */
export type PlanAccounts = NonNullable<HistorySample['accounts']>;

export function planAccounts(credentials: readonly Pick<Credential, 'id' | 'provider' | 'authIndex' | 'email' | 'apiKey'>[]): PlanAccounts {
  const excluded: PlanAccounts = {};
  const entries = credentials.flatMap(({ id, provider, authIndex, email, apiKey }) => {
    const login = email?.trim().toLowerCase();
    if (!authIndex) return [];
    if (apiKey) {
      excluded[`api:${authIndex}`] = { authIndex, provider, key: null };
      return [];
    }
    if (!login) return [];
    const key = createHash('sha256').update(JSON.stringify([provider, login])).digest('hex');
    return [[id, { authIndex, key, provider }] as const];
  });
  const seen = new Set<string>(), ambiguous = new Set<string>();
  for (const [, { key }] of entries) {
    if (seen.has(key)) ambiguous.add(key);
    seen.add(key);
  }
  return { ...excluded, ...Object.fromEntries(entries.filter(([, { key }]) => !ambiguous.has(key))) };
}
