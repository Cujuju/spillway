import { antigravityWindowFamily, windowBucket, FIVE_HOUR_MS, WEEK_MS } from '@shared/quotaValue';
import { accountsFor, remainingOf } from '../renderer/src/lib/forecastState';
import { poolShares, preparePoolEvidence } from '../renderer/src/lib/poolCapacity';
import type { ActivityBucket, Credential, HistorySample, UsageSnapshot } from '@shared/types';
import type { MobileProviderQuota } from '@shared/mobileCompanion';

export function mobileProviderQuotaPools(snapshot: UsageSnapshot | null, samples: HistorySample[], buckets: ActivityBucket[]) {
  const credentials = (snapshot?.credentials ?? []).filter((c) => !c.disabled && !c.apiKey);
  const evidence = preparePoolEvidence(samples, buckets);
  const summarize = (group: Credential[], keyFor: (c: Credential) => string | undefined) => {
    const shares = poolShares(samples, group, keyFor, buckets, evidence);
    const accounts = group.flatMap((c) => {
      const key = keyFor(c);
      return key === undefined ? [] : accountsFor([c], key, shares);
    });
    return accounts.length ? { remaining: remainingOf(accounts), accounts: accounts.length } : null;
  };
  const window = (group: Credential[], kind: 'fiveHour' | 'weekly') => summarize(group, (c) =>
    c.windows.find((w) => {
      if (w.scoped || w.usedPercent === null) return false;
      // Codex primary and secondary are slot names. Either can hold the weekly window.
      if (c.provider === 'codex' && w.durationMs === null) return false;
      return windowBucket(c.provider, w) === kind;
    })?.key);
  const scopedPool = (group: Credential[], family: NonNullable<ReturnType<typeof antigravityWindowFamily>>) => {
    const read = (duration: number | null) => summarize(group, (c) =>
      c.windows.find((w) => w.usedPercent !== null && w.durationMs === duration && antigravityWindowFamily(w.key) === family)?.key);
    const short = read(FIVE_HOUR_MS);
    const long = read(WEEK_MS);
    if (short && long) return short.remaining <= long.remaining ? short : long;
    return short ?? long ?? read(null);
  };
  const providerQuotaPools: MobileProviderQuota[] = [...new Set(credentials.map((c) => c.provider))].map((provider) => {
    const group = credentials.filter((c) => c.provider === provider);
    if (provider === 'antigravity') return { provider, columns: [
      { label: 'Gemini', pool: scopedPool(group, 'gemini') },
      { label: 'Claude & GPT', pool: scopedPool(group, 'thirdParty') },
    ] };
    const fiveHour = window(group, 'fiveHour');
    const columns = [
      ...(fiveHour ? [{ label: '5h', pool: fiveHour }] : []),
      { label: 'Week', pool: window(group, 'weekly') },
    ];
    return { provider, columns };
  });
  return providerQuotaPools;
}
