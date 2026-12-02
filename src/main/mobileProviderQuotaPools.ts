import { antigravityWindowFamily, windowAppliesToModel, windowBucket, FIVE_HOUR_MS, WEEK_MS, type QuotaBucket } from '@shared/quotaValue';
import { accountsFor, remainingOf } from '../renderer/src/lib/forecastState';
import { poolShares, preparePoolEvidence } from '../renderer/src/lib/poolCapacity';
import type { ActivityBucket, Credential, HistorySample, UsageSnapshot } from '@shared/types';
import type { MobileProviderQuota, MobileQuotaPool } from '@shared/mobileCompanion';

const columns = (short: MobileQuotaPool | null, long: MobileQuotaPool | null) => [
  ...(short ? [{ label: '5h', pool: short }] : []),
  { label: 'Week', pool: long },
];

export function mobileProviderQuotaPools(snapshot: UsageSnapshot | null, samples: HistorySample[], buckets: ActivityBucket[]) {
  const credentials = (snapshot?.credentials ?? []).filter((c) => !c.disabled && !c.apiKey);
  const evidence = preparePoolEvidence(samples, buckets);
  const summarize = (group: Credential[], keyFor: (c: Credential) => string | undefined, poolEvidence = evidence) => {
    const shares = poolShares(samples, group, keyFor, buckets, poolEvidence);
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
      const familyBuckets = buckets.filter((b) => b.provider === provider && windowAppliesToModel(provider, familyKey, b.model));
      const familyEvidence = preparePoolEvidence(samples, familyBuckets);
      const accounts = group.map((c) => ({
        ...c,
        windows: c.windows.filter((w) => antigravityWindowFamily(w.key) === family).map((w) => ({ ...w, scoped: false })),
      }));
      const read = (duration: number, kind: QuotaBucket) => summarize(accounts, (c) =>
        c.windows.find((w) => w.usedPercent !== null && w.durationMs === duration)?.key ??
        c.windows.find((w) => w.usedPercent !== null && w.durationMs === null && windowBucket(provider, w) === kind)?.key, familyEvidence);
      return { provider, id: `${provider}:${family}`, label, columns: columns(read(FIVE_HOUR_MS, 'fiveHour'), read(WEEK_MS, 'weekly')) };
    });
  });
}
