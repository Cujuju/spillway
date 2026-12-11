import { windowBucket, type QuotaBucket } from '@shared/quotaValue';
import { accountsFor, remainingOf } from '../renderer/src/lib/forecastState';
import { poolShares, preparePoolEvidence, type SessionValues } from '../renderer/src/lib/poolCapacity';
import type { Credential, HistorySample, UsageSnapshot } from '@shared/types';
import type { MobileProviderQuota, MobileQuotaPool } from '@shared/mobileCompanion';

const columns = (short: MobileQuotaPool | null, long: MobileQuotaPool | null) => [
  ...(short ? [{ label: '5h', pool: short }] : []),
  { label: 'Week', pool: long },
];

export function mobileProviderQuotaPools(snapshot: UsageSnapshot | null, samples: HistorySample[], values: SessionValues) {
  const credentials = (snapshot?.credentials ?? []).filter((c) => !c.disabled && !c.apiKey);
  const evidence = preparePoolEvidence(samples, values);
  const summarize = (group: Credential[], keyFor: (c: Credential) => string | undefined) => {
    const shares = poolShares(samples, group, keyFor, values, evidence);
    const accounts = group.flatMap((c) => {
      const key = keyFor(c);
      return key === undefined ? [] : accountsFor([c], key, shares);
    });
    return accounts.length ? { remaining: remainingOf(accounts), accounts: accounts.length } : null;
  };
  const window = (group: Credential[], kind: QuotaBucket) => summarize(group, (c) =>
    c.windows.find((w) => {
      if (w.scoped || w.usedPercent === null) return false;
      // Codex primary and secondary are slot names. Either can hold the weekly window.
      if (c.provider === 'codex' && w.durationMs === null) return false;
      return windowBucket(c.provider, w) === kind;
    })?.key);
  return [...new Set(credentials.map((c) => c.provider))].flatMap<MobileProviderQuota>((provider) => {
    const group = credentials.filter((c) => c.provider === provider);
    if (provider !== 'antigravity') return { provider, columns: columns(window(group, 'fiveHour'), window(group, 'weekly')) };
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
      return { provider, id: `${provider}:${family}`, label, columns: columns(window(accounts, 'fiveHour'), window(accounts, 'weekly')) };
    });
  });
}
