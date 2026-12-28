import { windowBucket, type QuotaBucket } from '@shared/quotaValue';
import { accountsFor, remainingOf } from '../renderer/src/lib/forecastState';
import { poolShares, preparePoolEvidence, type SessionValues } from '../renderer/src/lib/poolCapacity';
import type { Credential, HistorySample, LimitWindow, UsageSnapshot } from '@shared/types';
import type { MobileProviderQuota, MobileQuotaPool } from '@shared/mobileCompanion';

type WindowOf = (c: Credential) => LimitWindow | undefined;

/** A provider's pool row with its accounts and the window each column reads from them. */
export interface QuotaPoolRow {
  provider: string;
  id?: string;
  label?: string;
  accounts: Credential[];
  columns: { label: string; pool: MobileQuotaPool | null; capped?: boolean; windowOf: WindowOf }[];
}

export function quotaPoolRows(snapshot: UsageSnapshot | null, samples: HistorySample[], values: SessionValues): QuotaPoolRow[] {
  const credentials = (snapshot?.credentials ?? []).filter((c) => !c.disabled && !c.apiKey);
  const evidence = preparePoolEvidence(samples, values);
  const summarize = (group: Credential[], windowOf: WindowOf) => {
    const shares = poolShares(samples, group, (c) => windowOf(c)?.key, values, evidence);
    const accounts = group.flatMap((c) => {
      const key = windowOf(c)?.key;
      return key === undefined ? [] : accountsFor([c], key, shares);
    });
    return accounts.length ? { remaining: remainingOf(accounts), accounts: accounts.length } : null;
  };
  const windowIn = (kind: QuotaBucket, matches: (w: LimitWindow) => boolean): WindowOf => (c) =>
    c.windows.find((w) => !w.scoped && matches(w) && windowBucket(c.provider, w) === kind);
  const columns = (group: Credential[]) => {
    const column = (label: string, kind: QuotaBucket) => {
      const measured = windowIn(kind, (w) => w.usedPercent !== null);
      const rejected = windowIn(kind, (w) => w.status === 'rejected');
      return { label, pool: summarize(group, measured), windowOf: (c: Credential) => measured(c) ?? rejected(c) };
    };
    const short = column('5h', 'fiveHour');
    const week = column('Week', 'weekly');
    const weekExhausted = week.pool !== null && week.pool.remaining <= 0;
    return [...(short.pool ? [{ ...short, ...(weekExhausted ? { capped: true } : {}) }] : []), week];
  };
  return [...new Set(credentials.map((c) => c.provider))].flatMap<QuotaPoolRow>((provider) => {
    const group = credentials.filter((c) => c.provider === provider);
    if (provider !== 'antigravity') return { provider, accounts: group, columns: columns(group) };
    return ([['gemini', 'Gemini'], ['thirdParty', 'Claude & GPT']] as const).map(([family, label]) => {
      const familyKey = family === 'gemini' ? 'ag_gemini' : 'ag_claude';
      const summary = family === 'gemini' ? 'ag_summary:gemini' : 'ag_summary:3p';
      const accounts = group.map((c) => {
        const select = (key: string, kind: QuotaBucket) => {
          const candidates = c.windows.filter((w) => w.usedPercent !== null && windowBucket(provider, w) === kind);
          return candidates.find((w) => w.key === key) ?? candidates.find((w) => w.key === familyKey);
        };
        const selected = [select(`${summary}-5h`, 'fiveHour'), select(`${summary}-weekly`, 'weekly')];
        return { ...c, windows: selected.flatMap((w) => w ? [{ ...w, scoped: false }] : []) };
      });
      return { provider, id: `${provider}:${family}`, label, accounts, columns: columns(accounts) };
    });
  });
}

export const mobileProviderQuotaPools = (...input: Parameters<typeof quotaPoolRows>): MobileProviderQuota[] => providerQuotas(quotaPoolRows(...input));

export const providerQuotas = (rows: QuotaPoolRow[]): MobileProviderQuota[] =>
  rows.map(({ accounts: _accounts, columns, ...row }) => ({
    ...row,
    columns: columns.map(({ label, pool, capped }) => ({ label, pool, ...(capped ? { capped: true } : {}) })),
  }));
